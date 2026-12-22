import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import { DOCX_MIME, extractCvText } from './cv-text.ts';
import { parseCvText } from './cv-parser.ts';

type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

type CandidateRow = {
  id: string;
  full_name: string;
  phone_number: string;
  email: string | null;
  primary_skills: string;
  cv_storage_path: string | null;
  cv_file_name: string | null;
  whatsapp_message_id: string | null;
  status: string;
  source: string;
  created_at: string;
  cv_phone: string | null;
  parsed_at: string | null;
  applied_role: string | null;
  preferred_shift: string | null;
  availability: string | null;
  notice_period: string | null;
  salary_expectation: number | null;
  salary_currency: string | null;
  ai_summary: string | null;
  ai_extracted_at: string | null;
  role_assignment_source: string | null;
  role_confidence: number | null;
};

type CandidateMessageRow = {
  id: string;
  candidate_id: string;
  whatsapp_message_id: string;
  direction: string;
  message_type: string;
  text_body: string | null;
  caption: string | null;
  media_id: string | null;
  media_mime_type: string | null;
  media_file_name: string | null;
  media_storage_path: string | null;
  media_download_error: string | null;
  delivery_status: string | null;
  provider_payload: Json;
  message_timestamp: string;
  created_at: string;
};

type Database = {
  public: {
    Tables: {
      candidates: {
        Row: CandidateRow;
        Insert: Partial<CandidateRow> & Pick<CandidateRow, 'full_name' | 'phone_number'>;
        Update: Partial<CandidateRow>;
        Relationships: [];
      };
      candidate_messages: {
        Row: CandidateMessageRow;
        Insert: Partial<CandidateMessageRow> &
          Pick<CandidateMessageRow, 'candidate_id' | 'whatsapp_message_id' | 'direction' | 'message_type' | 'message_timestamp'>;
        Update: Partial<CandidateMessageRow>;
        Relationships: [];
      };
    };
    Views: Record<string, never>;
    Functions: Record<string, never>;
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

type WebhookSupabaseClient = SupabaseClient<Database, 'public'>;

const MAX_CHAT_MEDIA_BYTES = 50 * 1024 * 1024;
const CV_MIME_TYPES = new Set([
  'application/pdf',
  DOCX_MIME,
  'image/jpeg',
  'image/png',
  'image/webp',
]);

interface WhatsAppMessage {
  id?: string;
  from?: string;
  to?: string;
  from_me?: boolean;
  type?: string;
  timestamp?: string;
  [key: string]: unknown;
}

interface WhatsAppMetadata {
  phone_number_id?: string;
  display_phone_number?: string;
}

interface WhatsAppWebhookPayload {
  entry?: Array<{
    changes?: Array<{
      field?: string;
      value?: {
        metadata?: WhatsAppMetadata;
        messages?: WhatsAppMessage[];
        message_echoes?: WhatsAppMessage[];
        statuses?: unknown[];
      };
    }>;
  }>;
}

interface WhatsAppMedia {
  id?: string;
  filename?: string;
  mime_type?: string;
  caption?: string;
}

interface StoredMedia {
  storagePath: string | null;
  mimeType: string | null;
  fileName: string | null;
  bytes: Uint8Array | null;
  error: string | null;
}

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function secureStringEqual(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  if (leftBytes.length !== rightBytes.length) return false;

  let difference = 0;
  for (let index = 0; index < leftBytes.length; index++) {
    difference |= leftBytes[index] ^ rightBytes[index];
  }
  return difference === 0;
}

async function hasValidSignature(request: Request, rawBody: Uint8Array): Promise<boolean> {
  const signature = request.headers.get('x-hub-signature-256');
  if (!signature || !/^sha256=[0-9a-f]{64}$/i.test(signature)) {
    console.warn('Rejected webhook: X-Hub-Signature-256 header is missing or malformed.');
    return false;
  }

  const appSecret = requiredEnv('WHATSAPP_APP_SECRET');
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(appSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const bodyBuffer = new ArrayBuffer(rawBody.byteLength);
  new Uint8Array(bodyBuffer).set(rawBody);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, bodyBuffer));
  const expected = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const isValid = secureStringEqual(signature.slice('sha256='.length).toLowerCase(), expected);
  if (!isValid) {
    console.warn('Rejected webhook: signature does not match the configured WHATSAPP_APP_SECRET.');
  }
  return isValid;
}

function safeFileName(fileName: string, mimeType: string): string {
  const fallbackExtension = mimeType === 'application/pdf'
    ? 'pdf'
    : mimeType === DOCX_MIME
    ? 'docx'
    : (mimeType.split('/')[1] || 'bin');
  const baseName = fileName.split(/[\\/]/).pop()?.trim() || `attachment.${fallbackExtension}`;
  const sanitized = baseName.normalize('NFKC').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  return sanitized || `attachment.${fallbackExtension}`;
}

function safePathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

function normalizePhone(phone: string): string {
  return phone.replace(/\D/g, '');
}

function getMedia(message: WhatsAppMessage): WhatsAppMedia | null {
  const value = message[message.type || ''];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as WhatsAppMedia;
}

function getText(message: WhatsAppMessage, media: WhatsAppMedia | null): string | null {
  const type = message.type || 'unknown';
  const value = message[type];
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const body = value as Record<string, unknown>;
    if (typeof body.body === 'string') return body.body;
    if (typeof body.text === 'string') return body.text;
    if (typeof body.caption === 'string') return body.caption;
    if (type === 'interactive') {
      const button = body.button_reply as Record<string, unknown> | undefined;
      const list = body.list_reply as Record<string, unknown> | undefined;
      if (typeof button?.title === 'string') return button.title;
      if (typeof list?.title === 'string') return list.title;
    }
    if (type === 'location') {
      const latitude = body.latitude;
      const longitude = body.longitude;
      if (typeof latitude === 'number' && typeof longitude === 'number') {
        return `${String(body.name || 'Location')}: ${latitude}, ${longitude}`;
      }
    }
    if (type === 'reaction' && typeof body.emoji === 'string') return body.emoji;
    if (type === 'contacts') return JSON.stringify(body);
  }
  return media?.caption || null;
}

async function findOrCreateCandidate(
  supabase: WebhookSupabaseClient,
  senderPhone: string,
): Promise<string> {
  const normalizedPhone = normalizePhone(senderPhone) || senderPhone;
  const phoneVariants = [...new Set([senderPhone, normalizedPhone])];
  const { data: existing, error: lookupError } = await supabase
    .from('candidates')
    .select('id')
    .in('phone_number', phoneVariants)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (lookupError) throw lookupError;
  if (existing) return existing.id;

  const { data: created, error: insertError } = await supabase
    .from('candidates')
    .insert({
      full_name: `Candidate (${normalizedPhone})`,
      phone_number: normalizedPhone,
      email: null,
      primary_skills: 'Pending Review',
      status: 'new',
      source: 'whatsapp',
    })
    .select('id')
    .single();
  if (insertError) throw insertError;
  return created.id;
}

async function findCandidateByPhone(
  supabase: WebhookSupabaseClient,
  phone: string,
): Promise<string | null> {
  const normalizedPhone = normalizePhone(phone) || phone;
  const phoneVariants = [...new Set([phone, normalizedPhone])];
  const { data: candidate, error } = await supabase
    .from('candidates')
    .select('id')
    .in('phone_number', phoneVariants)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return candidate?.id ?? null;
}

function isOutgoingEcho(message: WhatsAppMessage, metadata: WhatsAppMetadata | undefined): boolean {
  if (message.from_me === true) return true;
  if (!message.from) return false;

  const sender = normalizePhone(message.from);
  const businessPhone = normalizePhone(metadata?.display_phone_number || '');
  const sentFromBusinessPhone = !!businessPhone && sender === businessPhone;
  const sentFromPhoneNumberId = !!metadata?.phone_number_id && message.from === metadata.phone_number_id;

  // wamid IDs are used for both directions and cannot identify an outgoing echo.
  return sentFromBusinessPhone || sentFromPhoneNumberId;
}

async function downloadAndStoreMedia(
  supabase: WebhookSupabaseClient,
  messageId: string,
  media: WhatsAppMedia,
  graphApiVersion: string,
  whatsappAccessToken: string,
): Promise<StoredMedia> {
  if (!media.id) {
    return {
      storagePath: null,
      mimeType: media.mime_type || null,
      fileName: media.filename || null,
      bytes: null,
      error: null,
    };
  }

  const mediaInfoResponse = await fetch(
    `https://graph.facebook.com/${graphApiVersion}/${encodeURIComponent(media.id)}`,
    { headers: { Authorization: `Bearer ${whatsappAccessToken}` } },
  );
  if (!mediaInfoResponse.ok) {
    throw new Error(`WhatsApp media lookup failed with status ${mediaInfoResponse.status}.`);
  }

  const mediaInfo = await mediaInfoResponse.json();
  const mediaUrl = typeof mediaInfo.url === 'string' ? mediaInfo.url : '';
  const mimeType = typeof mediaInfo.mime_type === 'string'
    ? mediaInfo.mime_type.toLowerCase()
    : (media.mime_type || '').toLowerCase();
  if (!mediaUrl) throw new Error('WhatsApp media lookup did not return a download URL.');

  const mediaResponse = await fetch(mediaUrl, {
    headers: { Authorization: `Bearer ${whatsappAccessToken}` },
  });
  if (!mediaResponse.ok) {
    throw new Error(`WhatsApp media download failed with status ${mediaResponse.status}.`);
  }

  const contentLength = Number(mediaResponse.headers.get('content-length') || 0);
  if (contentLength > MAX_CHAT_MEDIA_BYTES) {
    throw new Error('WhatsApp attachment exceeds the 50 MB file limit.');
  }
  const bytes = new Uint8Array(await mediaResponse.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_CHAT_MEDIA_BYTES) {
    throw new Error('WhatsApp attachment is empty or exceeds the 50 MB file limit.');
  }

  const fileName = safeFileName(media.filename || '', mimeType);
  const storagePath = `${safePathSegment(messageId)}/${fileName}`;
  const { error: uploadError } = await supabase.storage
    .from('candidate-chat-media')
    .upload(storagePath, bytes, {
      contentType: mimeType || 'application/octet-stream',
      upsert: true,
    });
  if (uploadError) throw uploadError;

  return { storagePath, mimeType: mimeType || null, fileName, bytes, error: null };
}

async function saveWhatsAppMessage(
  supabase: WebhookSupabaseClient,
  message: WhatsAppMessage,
  direction: 'inbound' | 'outbound',
  candidatePhone: string,
  graphApiVersion: string,
  whatsappAccessToken: string,
): Promise<void> {
  const messageId = message.id;
  if (!messageId || !candidatePhone) {
    console.warn('Skipping WhatsApp message with missing message ID or candidate phone.');
    return;
  }

  const { data: existing, error: lookupError } = await supabase
    .from('candidate_messages')
    .select('id, candidate_id')
    .eq('whatsapp_message_id', messageId)
    .maybeSingle();
  if (lookupError) throw lookupError;
  if (existing && direction === 'outbound') return;

  const candidateId = existing?.candidate_id || (direction === 'inbound'
    ? await findOrCreateCandidate(supabase, candidatePhone)
    : await findCandidateByPhone(supabase, candidatePhone));
  if (!candidateId) {
    console.warn(`Skipping outbound WhatsApp echo ${messageId}: no candidate matches recipient phone.`);
    return;
  }

  const media = getMedia(message);
  let storedMedia: StoredMedia = {
    storagePath: null,
    mimeType: media?.mime_type || null,
    fileName: media?.filename || null,
    bytes: null,
    error: null,
  };
  if (media?.id) {
    try {
      storedMedia = await downloadAndStoreMedia(
        supabase,
        messageId,
        media,
        graphApiVersion,
        whatsappAccessToken,
      );
    } catch (error) {
      storedMedia.error = error instanceof Error ? error.message : String(error);
      console.error(`WhatsApp media download failed for message ${messageId}:`, error);
    }
  }

  const timestampSeconds = Number(message.timestamp);
  const messageTimestamp = Number.isFinite(timestampSeconds) && timestampSeconds > 0
    ? new Date(timestampSeconds * 1000).toISOString()
    : new Date().toISOString();
  const { error: insertError } = existing
    ? { error: null }
    : await supabase.from('candidate_messages').insert({
      candidate_id: candidateId,
      whatsapp_message_id: messageId,
      direction,
      message_type: message.type || 'unknown',
      text_body: getText(message, media),
      caption: media?.caption || null,
      media_id: media?.id || null,
      media_mime_type: storedMedia.mimeType,
      media_file_name: storedMedia.fileName,
      media_storage_path: storedMedia.storagePath,
      media_download_error: storedMedia.error,
      delivery_status: direction === 'outbound' ? 'sent' : 'received',
      provider_payload: JSON.parse(JSON.stringify(message)) as Json,
      message_timestamp: messageTimestamp,
    });
  if (insertError?.code === '23505' && direction === 'outbound') {
    return;
  }
  if (insertError && insertError.code !== '23505') throw insertError;

  if (existing || insertError?.code === '23505') {
    const { error: mediaUpdateError } = await supabase
      .from('candidate_messages')
      .update({
        media_mime_type: storedMedia.mimeType,
        media_file_name: storedMedia.fileName,
        media_storage_path: storedMedia.storagePath,
        media_download_error: storedMedia.error,
      })
      .eq('whatsapp_message_id', messageId);
    if (mediaUpdateError) throw mediaUpdateError;
  }

  if (storedMedia.error) {
    throw new Error(`WhatsApp media could not be stored for message ${messageId}: ${storedMedia.error}`);
  }

  if (
    direction === 'inbound' &&
    storedMedia.storagePath &&
    storedMedia.bytes &&
    media &&
    (message.type === 'document' || message.type === 'image') &&
    storedMedia.mimeType &&
    CV_MIME_TYPES.has(storedMedia.mimeType)
  ) {
    const fileName = safeFileName(media.filename || '', storedMedia.mimeType);
    const { error: candidateUpdateError } = await supabase
      .from('candidates')
      .update({
        cv_storage_path: null,
        cv_file_name: fileName,
        whatsapp_message_id: messageId,
      })
      .eq('id', candidateId);
    if (candidateUpdateError) throw candidateUpdateError;

    if (storedMedia.mimeType === 'application/pdf' || storedMedia.mimeType === DOCX_MIME) {
      try {
        const text = await extractCvText(storedMedia.bytes, storedMedia.mimeType);
        const parsed = parseCvText(text, fileName);
        const update: Partial<CandidateRow> = { parsed_at: new Date().toISOString() };
        if (parsed.fullName) update.full_name = parsed.fullName;
        if (parsed.email) update.email = parsed.email;
        if (parsed.phone) update.cv_phone = parsed.phone;
        if (parsed.skills) update.primary_skills = parsed.skills;
        const { error: parseUpdateError } = await supabase
          .from('candidates')
          .update(update)
          .eq('id', candidateId);
        if (parseUpdateError) throw parseUpdateError;
      } catch (error) {
        console.error(`CV parsing failed for message ${messageId}; chat message remains saved:`, error);
      }
    }
  }
}

Deno.serve(async (request: Request): Promise<Response> => {
  const url = new URL(request.url);

  if (request.method === 'GET') {
    try {
      const verifyToken = requiredEnv('WHATSAPP_VERIFY_TOKEN');
      const mode = url.searchParams.get('hub.mode');
      const token = url.searchParams.get('hub.verify_token') || '';
      const challenge = url.searchParams.get('hub.challenge');

      if (mode === 'subscribe' && challenge && secureStringEqual(token, verifyToken)) {
        return new Response(challenge, { status: 200 });
      }
      return new Response('Verification failed', { status: 403 });
    } catch (error) {
      console.error('WhatsApp webhook verification configuration error:', error);
      return new Response('Webhook is not configured', { status: 500 });
    }
  }

  if (request.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, POST' } });
  }

  try {
    const rawBody = new Uint8Array(await request.arrayBuffer());
    if (rawBody.byteLength > 1_000_000) {
      return new Response('Payload too large', { status: 413 });
    }
    if (!await hasValidSignature(request, rawBody)) {
      console.warn('Rejected webhook: invalid or missing signature.');
      return new Response('Invalid webhook signature', { status: 401 });
    }

    const supabase = createClient<Database>(
      requiredEnv('SUPABASE_URL'),
      requiredEnv('SUPABASE_SERVICE_ROLE_KEY'),
      { auth: { autoRefreshToken: false, persistSession: false } },
    );
    const graphApiVersion = requiredEnv('WHATSAPP_GRAPH_API_VERSION');
    const whatsappAccessToken = requiredEnv('WHATSAPP_ACCESS_TOKEN');
    const payload = JSON.parse(new TextDecoder().decode(rawBody)) as WhatsAppWebhookPayload;

    const summary = (payload.entry || []).flatMap((entry) =>
      (entry.changes || []).map((change) => ({
        field: change.field ?? 'unknown',
        phoneNumberId: change.value?.metadata?.phone_number_id ?? 'unknown',
        displayPhoneNumber: change.value?.metadata?.display_phone_number ?? 'unknown',
        messageTypes: (change.value?.messages || []).map((message) => message.type ?? 'unknown'),
        statusCount: (change.value?.statuses || []).length,
      }))
    );
    console.log('WhatsApp webhook received:', JSON.stringify(summary));

    for (const entry of payload.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value;
        const metadata = value?.metadata;
        const messages = value?.messages || [];
        const messageEchoes = value?.message_echoes || [];
        const processMessage = async (
          message: WhatsAppMessage,
          isExplicitEcho: boolean,
        ): Promise<void> => {
          const direction = isExplicitEcho || isOutgoingEcho(message, metadata) ? 'outbound' : 'inbound';
          const candidatePhone = direction === 'outbound' ? message.to : message.from;
          if (!candidatePhone) {
            console.warn(`Skipping WhatsApp message ${message.id || '(unknown ID)'} with no candidate phone.`);
            return;
          }
          await saveWhatsAppMessage(
            supabase,
            message,
            direction,
            candidatePhone,
            graphApiVersion,
            whatsappAccessToken,
          );
        };

        // Process explicit echoes first so a duplicate in `messages` cannot
        // be stored as inbound before its outbound classification is known.
        for (const message of messageEchoes) {
          await processMessage(message, true);
        }
        for (const message of messages) {
          await processMessage(message, false);
        }
      }
    }

    return Response.json({ success: true });
  } catch (error) {
    console.error('WhatsApp webhook processing failed:', error);
    return Response.json({ error: 'Webhook processing failed' }, { status: 500 });
  }
});