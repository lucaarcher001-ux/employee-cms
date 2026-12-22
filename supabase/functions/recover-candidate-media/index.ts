import { createClient } from 'jsr:@supabase/supabase-js@2';

const BATCH_SIZE = 5;
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const CV_MIME_TYPES = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/jpeg',
  'image/png',
  'image/webp',
]);
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

type PendingMessage = {
  id: string;
  candidate_id: string;
  whatsapp_message_id: string;
  media_id: string;
  message_type: string;
  media_mime_type: string | null;
  media_file_name: string | null;
  provider_payload: Record<string, unknown> | null;
  created_at: string;
};

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: CORS_HEADERS });
}

function safePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function safeFileName(fileName: string, mimeType: string): string {
  const fallbackExtension = mimeType === 'application/pdf'
    ? 'pdf'
    : mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ? 'docx'
    : (mimeType.split('/')[1] || 'bin');
  const baseName = fileName.split(/[\\/]/).pop()?.trim() || `attachment.${fallbackExtension}`;
  const sanitized = baseName.normalize('NFKC').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  return sanitized || `attachment.${fallbackExtension}`;
}

function parseCursor(value: unknown): { createdAt: string; id: string } | null {
  if (typeof value !== 'string' || !value) return null;
  const separator = value.lastIndexOf('|');
  if (separator <= 0) throw new Error('Invalid pagination cursor.');

  const createdAt = value.slice(0, separator);
  const id = value.slice(separator + 1);
  if (Number.isNaN(Date.parse(createdAt)) || !/^[0-9a-f-]{36}$/i.test(id)) {
    throw new Error('Invalid pagination cursor.');
  }
  return { createdAt, id };
}

function getFileName(payload: Record<string, unknown> | null, messageType: string): string {
  const media = payload?.[messageType];
  if (!media || typeof media !== 'object' || Array.isArray(media)) return '';
  const fileName = (media as Record<string, unknown>).filename;
  return typeof fileName === 'string' ? fileName : '';
}

async function downloadMedia(
  mediaId: string,
  graphApiVersion: string,
  accessToken: string,
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const infoResponse = await fetch(
    `https://graph.facebook.com/${graphApiVersion}/${encodeURIComponent(mediaId)}`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  if (!infoResponse.ok) {
    throw new Error(`WhatsApp media lookup failed with status ${infoResponse.status}.`);
  }

  const info = await infoResponse.json();
  const mediaUrl = typeof info.url === 'string' ? info.url : '';
  const mimeType = typeof info.mime_type === 'string' ? info.mime_type.toLowerCase() : '';
  if (!mediaUrl || !CV_MIME_TYPES.has(mimeType)) {
    throw new Error('WhatsApp media is missing a URL or has an unsupported CV file type.');
  }

  const mediaResponse = await fetch(mediaUrl, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!mediaResponse.ok) {
    throw new Error(`WhatsApp media download failed with status ${mediaResponse.status}.`);
  }

  const contentLength = Number(mediaResponse.headers.get('content-length') || 0);
  if (contentLength > MAX_MEDIA_BYTES) {
    throw new Error('CV exceeds the 50 MB file limit.');
  }
  const bytes = new Uint8Array(await mediaResponse.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_MEDIA_BYTES) {
    throw new Error('CV is empty or exceeds the 50 MB file limit.');
  }

  return { bytes, mimeType };
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405);

  try {
    const tokenMatch = (request.headers.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
    if (!tokenMatch) return jsonResponse({ error: 'Authentication required.' }, 401);

    const supabase = createClient(requiredEnv('SUPABASE_URL'), requiredEnv('SUPABASE_SERVICE_ROLE_KEY'), {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data: authData, error: authError } = await supabase.auth.getUser(tokenMatch[1]);
    if (authError || !authData.user) return jsonResponse({ error: 'Invalid or expired session.' }, 401);

    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', authData.user.id)
      .maybeSingle();
    if (profileError) throw profileError;
    if (!profile || !['hr', 'admin'].includes(profile.role)) {
      return jsonResponse({ error: 'HR/Admin access required.' }, 403);
    }

    let requestBody: unknown = {};
    try {
      requestBody = await request.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    const cursor = parseCursor(
      requestBody && typeof requestBody === 'object' && 'cursor' in requestBody
        ? requestBody.cursor
        : null,
    );

    let query = supabase
      .from('candidate_messages')
      .select('id, candidate_id, whatsapp_message_id, media_id, message_type, media_mime_type, media_file_name, provider_payload, created_at')
      .eq('direction', 'inbound')
      .in('message_type', ['document', 'image'])
      .not('media_id', 'is', null)
      .is('media_storage_path', null)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(BATCH_SIZE);
    if (cursor) {
      query = query.or(
        `created_at.gt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.gt.${cursor.id})`,
      );
    }

    const { data: messages, error: messagesError } = await query;
    if (messagesError) throw messagesError;

    const graphApiVersion = requiredEnv('WHATSAPP_GRAPH_API_VERSION');
    const whatsappAccessToken = requiredEnv('WHATSAPP_ACCESS_TOKEN');
    let recovered = 0;
    let failed = 0;
    let cvCopies = 0;
    let firstFailure: string | null = null;

    for (const message of (messages || []) as PendingMessage[]) {
      try {
        const { bytes, mimeType } = await downloadMedia(
          message.media_id,
          graphApiVersion,
          whatsappAccessToken,
        );
        const originalFileName = getFileName(message.provider_payload, message.message_type) ||
          message.media_file_name || '';
        const fileName = safeFileName(originalFileName, mimeType);
        const chatPath = `${safePathSegment(message.whatsapp_message_id)}/${fileName}`;

        const { error: chatUploadError } = await supabase.storage
          .from('candidate-chat-media')
          .upload(chatPath, bytes, { contentType: mimeType, upsert: true });
        if (chatUploadError) throw chatUploadError;

        const { error: candidateUpdateError } = await supabase
          .from('candidates')
          .update({
            cv_storage_path: null,
            cv_file_name: fileName,
            whatsapp_message_id: message.whatsapp_message_id,
          })
          .eq('id', message.candidate_id);
        if (candidateUpdateError) throw candidateUpdateError;

        const { error: messageUpdateError } = await supabase
          .from('candidate_messages')
          .update({
            media_mime_type: mimeType,
            media_file_name: fileName,
            media_storage_path: chatPath,
            candidate_cv_storage_path: null,
            media_download_error: null,
          })
          .eq('id', message.id);
        if (messageUpdateError) throw messageUpdateError;

        recovered++;
        cvCopies++;
      } catch (error) {
        failed++;
        const failure = error instanceof Error ? error.message : String(error);
        firstFailure ||= failure;
        console.error(`Could not recover WhatsApp media ${message.whatsapp_message_id}:`, error);
        const { error: updateError } = await supabase
          .from('candidate_messages')
          .update({ media_download_error: failure })
          .eq('id', message.id);
        if (updateError) throw updateError;
      }
    }

    const last = messages && messages.length === BATCH_SIZE ? messages[messages.length - 1] : null;
    return jsonResponse({
      checked: messages?.length || 0,
      recovered,
      cvCopies,
      failed,
      firstFailure,
      nextCursor: last ? `${last.created_at}|${last.id}` : null,
    });
  } catch (error) {
    console.error('Candidate media recovery failed:', error);
    const message = error instanceof Error ? error.message : 'Unexpected error.';
    if (message === 'Invalid pagination cursor.') return jsonResponse({ error: message }, 400);
    return jsonResponse({ error: 'Could not recover candidate media.' }, 500);
  }
});
