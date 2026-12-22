import { createClient } from 'jsr:@supabase/supabase-js@2';
import { DOCX_MIME, extractCvText, PDF_MIME } from './cv-text.ts';
import { parseCvText } from './cv-parser.ts';

const BATCH_SIZE = 8;
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return Response.json(body, { status, headers: CORS_HEADERS });
}

function mimeFromName(name: string): string | null {
  const lower = name.toLowerCase();
  if (lower.endsWith('.pdf')) return PDF_MIME;
  if (lower.endsWith('.docx')) return DOCX_MIME;
  return null;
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
      .from('candidates')
      .select('id, full_name, email, cv_phone, primary_skills, cv_storage_path, cv_file_name, created_at')
      .or('full_name.like."Candidate (%",primary_skills.is.null,primary_skills.eq."Pending Review"')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(BATCH_SIZE);
    if (cursor) {
      query = query.or(
        `created_at.gt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.gt.${cursor.id})`,
      );
    }

    const { data: rows, error: rowsError } = await query;
    if (rowsError) throw rowsError;

    let updated = 0;
    let skipped = 0;
    let failed = 0;

    for (const row of rows || []) {
      const { data: latestCv, error: latestCvError } = await supabase
        .from('candidate_messages')
        .select('media_mime_type, media_file_name, media_storage_path, candidate_cv_storage_path')
        .eq('candidate_id', row.id)
        .eq('direction', 'inbound')
        .in('message_type', ['document', 'image'])
        .in('media_mime_type', [PDF_MIME, DOCX_MIME])
        .not('media_id', 'is', null)
        .or('media_storage_path.not.is.null,candidate_cv_storage_path.not.is.null')
        .order('message_timestamp', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestCvError) throw latestCvError;

      const mimeType = latestCv?.media_mime_type ||
        mimeFromName(row.cv_file_name || row.cv_storage_path || '');
      if (!mimeType) {
        skipped++;
        continue;
      }

      try {
        const sources = [
          ...(latestCv?.media_storage_path
            ? [{ bucket: 'candidate-chat-media', path: latestCv.media_storage_path }]
            : []),
          ...(latestCv?.candidate_cv_storage_path
            ? [{ bucket: 'candidate-cvs', path: latestCv.candidate_cv_storage_path }]
            : []),
          ...(row.cv_storage_path
            ? [{ bucket: 'candidate-cvs', path: row.cv_storage_path }]
            : []),
        ];
        let file: Blob | null = null;
        let downloadError: Error | null = null;
        for (const source of sources) {
          const result = await supabase.storage.from(source.bucket).download(source.path);
          if (!result.error && result.data) {
            file = result.data;
            break;
          }
          downloadError = result.error || new Error('Download returned no file.');
        }
        if (!file) throw downloadError || new Error('No stored CV file is available.');

        const bytes = new Uint8Array(await file.arrayBuffer());
        const text = await extractCvText(bytes, mimeType);
        const parsed = parseCvText(text, row.cv_file_name || '');

        const update: Record<string, string> = { parsed_at: new Date().toISOString() };
        if (parsed.fullName && String(row.full_name || '').startsWith('Candidate (')) {
          update.full_name = parsed.fullName;
        }
        if (parsed.email && !row.email) update.email = parsed.email;
        if (parsed.phone && !row.cv_phone) update.cv_phone = parsed.phone;
        const skillsPlaceholder = !row.primary_skills || row.primary_skills === 'Pending Review';
        if (parsed.skills && skillsPlaceholder) update.primary_skills = parsed.skills;

        const { error: updateError } = await supabase.from('candidates').update(update).eq('id', row.id);
        if (updateError) throw updateError;
        updated++;
      } catch (error) {
        failed++;
        console.error(`Re-parse failed for candidate ${row.id}:`, error);
      }
    }

    const last = rows && rows.length === BATCH_SIZE ? rows[rows.length - 1] : null;
    const nextCursor = last ? `${last.created_at}|${last.id}` : null;
    return jsonResponse({
      success: true,
      checked: rows?.length || 0,
      updated,
      skipped,
      failed,
      nextCursor,
    }, 200);
  } catch (error) {
    console.error('CV re-parse failed:', error);
    const message = error instanceof Error ? error.message : 'Unexpected error.';
    if (message === 'Invalid pagination cursor.') return jsonResponse({ error: message }, 400);
    return jsonResponse({ error: 'Could not re-parse CVs.' }, 500);
  }
});
