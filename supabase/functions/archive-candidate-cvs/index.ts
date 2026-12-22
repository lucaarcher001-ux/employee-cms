import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2';
import { strToU8, zipSync } from 'npm:fflate@0.8.3';

type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

type CandidateMessageRow = {
  id: string;
  candidate_id: string;
  whatsapp_message_id: string;
  direction: string;
  message_type: string;
  media_id: string | null;
  media_mime_type: string | null;
  media_file_name: string | null;
  media_storage_path: string | null;
  candidate_cv_storage_path: string | null;
  cv_archive_batch_id: string | null;
  cv_archived_at: string | null;
  message_timestamp: string;
};

type CandidateRow = {
  id: string;
  whatsapp_message_id: string | null;
  cv_storage_path: string | null;
};

type ProfileRow = {
  id: string;
  role: string;
};

type ArchiveBatchRow = {
  id: string;
  created_by: string | null;
  created_at: string;
  cutoff_at: string;
  zip_file_name: string;
  item_count: number;
  total_bytes: number;
  status: string;
  completed_at: string | null;
};

type ArchiveItemRow = {
  id: string;
  archive_batch_id: string;
  candidate_message_id: string | null;
  candidate_id: string | null;
  whatsapp_message_id: string;
  received_at: string;
  original_file_name: string;
  media_mime_type: string;
  media_storage_path: string | null;
  candidate_cv_storage_path: string | null;
  file_size_bytes: number;
};

type Database = {
  public: {
    Tables: {
      profiles: {
        Row: ProfileRow;
        Insert: Partial<ProfileRow>;
        Update: Partial<ProfileRow>;
        Relationships: [];
      };
      candidates: {
        Row: CandidateRow;
        Insert: Partial<CandidateRow>;
        Update: Partial<CandidateRow>;
        Relationships: [];
      };
      candidate_messages: {
        Row: CandidateMessageRow;
        Insert: Partial<CandidateMessageRow>;
        Update: Partial<CandidateMessageRow>;
        Relationships: [];
      };
      candidate_cv_archive_batches: {
        Row: ArchiveBatchRow;
        Insert: Partial<ArchiveBatchRow>;
        Update: Partial<ArchiveBatchRow>;
        Relationships: [];
      };
      candidate_cv_archive_items: {
        Row: ArchiveItemRow;
        Insert: Partial<ArchiveItemRow>;
        Update: Partial<ArchiveItemRow>;
        Relationships: [];
      };
    };
    Views: {
      candidate_cv_stats: {
        Row: { candidate_id: string; cv_received_count: number };
        Relationships: [];
      };
    };
    Functions: {
      create_candidate_cv_archive_batch: {
        Args: {
          p_created_by: string;
          p_cutoff_at: string;
          p_zip_file_name: string;
          p_total_bytes: number;
          p_items: Json;
        };
        Returns: string;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

type AdminSupabaseClient = SupabaseClient<Database, 'public'>;

const CV_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'image/jpeg',
  'image/png',
  'image/webp',
];
const MAX_ARCHIVE_FILES = 50;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Expose-Headers': 'Content-Disposition, X-Archive-Batch-Id, X-Archive-More',
};

type ArchiveSource = {
  id: string;
  candidate_id: string;
  whatsapp_message_id: string;
  message_timestamp: string;
  message_type: string;
  media_mime_type: string;
  media_file_name: string | null;
  media_storage_path: string | null;
  candidate_cv_storage_path: string | null;
  cv_archive_batch_id?: string | null;
  file_size_bytes?: number;
};

function requiredEnv(name: string): string {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: CORS_HEADERS });
}

function safeFileName(fileName: string): string {
  const baseName = fileName.split(/[\\/]/).pop()?.trim() || 'cv';
  return baseName.normalize('NFKC').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'cv';
}

function safePathSegment(value: string): string {
  return value.normalize('NFKC').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'message';
}

function datePartsInPakistan(timestamp: string): { date: string; month: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const date = `${values.year}-${values.month}-${values.day}`;
  return { date, month: `${values.year}-${values.month}` };
}

function csvCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function archiveFileName(now = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `CV_Archive_${values.year}-${values.month}-${values.day}_${values.hour}${values.minute}${values.second}.zip`;
}

async function buildZip(
  supabase: AdminSupabaseClient,
  items: ArchiveSource[],
  fileName: string,
): Promise<{ bytes: Uint8Array; totalBytes: number }> {
  const files: Record<string, Uint8Array> = {};
  const manifest = [
    ['candidate_id', 'received_at_pkt', 'original_file_name', 'whatsapp_message_id'],
  ];
  let totalBytes = 0;

  for (const item of items) {
    const sources: Array<{ bucket: string; path: string }> = [
      ...(item.media_storage_path
        ? [{ bucket: 'candidate-chat-media', path: item.media_storage_path }]
        : []),
      ...(item.candidate_cv_storage_path
        ? [{ bucket: 'candidate-cvs', path: item.candidate_cv_storage_path }]
        : []),
    ];
    let bytes: Uint8Array | null = null;
    let lastError: Error | null = null;

    for (const source of sources) {
      const { data, error } = await supabase.storage.from(source.bucket).download(source.path);
      if (error || !data) {
        lastError = error || new Error('Storage returned no file.');
        continue;
      }

      bytes = new Uint8Array(await data.arrayBuffer());
      break;
    }

    if (!bytes) {
      console.error(`Could not read archived CV message ${item.id}:`, lastError);
      throw new Error(`Could not read one of the eligible CV files (message ${item.id}). No archive was created.`);
    }
    if (bytes.length === 0 || bytes.length > 50 * 1024 * 1024) {
      throw new Error(`CV file ${item.id} is empty or exceeds the supported 50 MB limit.`);
    }
    if (totalBytes + bytes.length > MAX_ARCHIVE_BYTES && Object.keys(files).length > 0) break;

    const { date, month } = datePartsInPakistan(item.message_timestamp);
    const filePath = `${month}/${date}_${item.candidate_id}_${safePathSegment(item.whatsapp_message_id)}_${safeFileName(item.media_file_name || 'cv')}`;
    if (files[filePath]) throw new Error(`Duplicate archive filename for message ${item.id}.`);
    files[filePath] = bytes;
    totalBytes += bytes.length;
    item.file_size_bytes = bytes.length;
    manifest.push([
      item.candidate_id,
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Karachi',
        dateStyle: 'medium',
        timeStyle: 'medium',
      }).format(new Date(item.message_timestamp)),
      item.media_file_name || '',
      item.whatsapp_message_id,
    ]);
  }

  const selectedItems = items.filter((item) => item.file_size_bytes !== undefined);
  if (!selectedItems.length) throw new Error('No eligible CV files were available to archive.');

  files['manifest.csv'] = strToU8(manifest.map((row) => row.map(csvCell).join(',')).join('\r\n'));
  // CV formats are already compressed; storing ZIP entries avoids spending the Edge Function CPU budget re-compressing them.
  return { bytes: zipSync(files, { level: 0 }), totalBytes };
}

function zipResponse(
  zip: Uint8Array,
  fileName: string,
  batchId: string,
  moreAvailable: boolean,
): Response {
  const zipBuffer = new ArrayBuffer(zip.byteLength);
  new Uint8Array(zipBuffer).set(zip);
  return new Response(zipBuffer, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${fileName}"`,
      'X-Archive-Batch-Id': batchId,
      'X-Archive-More': String(moreAvailable),
    },
  });
}

type AuthorizationResult =
  | { supabase: AdminSupabaseClient; userId: string }
  | { errorResponse: Response };

async function authorize(request: Request): Promise<AuthorizationResult> {
  const tokenMatch = (request.headers.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  if (!tokenMatch) return { errorResponse: jsonResponse({ error: 'Authentication required.' }, 401) };

  const supabase = createClient<Database>(requiredEnv('SUPABASE_URL'), requiredEnv('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: authData, error: authError } = await supabase.auth.getUser(tokenMatch[1]);
  if (authError || !authData.user) {
    return { errorResponse: jsonResponse({ error: 'Invalid or expired session.' }, 401) };
  }

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('role')
    .eq('id', authData.user.id)
    .maybeSingle();
  if (profileError) throw profileError;
  if (!profile || !['hr', 'admin'].includes(profile.role)) {
    return { errorResponse: jsonResponse({ error: 'HR/Admin access required.' }, 403) };
  }

  return { supabase, userId: authData.user.id };
}

async function listPendingBatches(supabase: AdminSupabaseClient): Promise<Response> {
  const { data, error } = await supabase
    .from('candidate_cv_archive_batches')
    .select('id, created_at, cutoff_at, zip_file_name, item_count, total_bytes, status')
    .eq('status', 'prepared')
    .order('created_at', { ascending: true });
  if (error) throw error;
  return jsonResponse({ batches: data || [] });
}

async function prepareArchive(
  supabase: AdminSupabaseClient,
  userId: string,
): Promise<Response> {
  const cutoffAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from('candidate_messages')
    .select('id, candidate_id, whatsapp_message_id, message_timestamp, message_type, media_mime_type, media_file_name, media_storage_path, candidate_cv_storage_path, cv_archive_batch_id')
    .eq('direction', 'inbound')
    .in('message_type', ['document', 'image'])
    .in('media_mime_type', CV_MIME_TYPES)
    .not('media_id', 'is', null)
    .lt('message_timestamp', cutoffAt)
    .is('cv_archive_batch_id', null)
    .or('media_storage_path.not.is.null,candidate_cv_storage_path.not.is.null')
    .order('message_timestamp', { ascending: true })
    .order('id', { ascending: true })
    .limit(100);
  if (error) throw error;

  const rows = (data || []) as ArchiveSource[];
  if (!rows.length) {
    return jsonResponse({ message: 'No unarchived CVs older than 30 days were found.', count: 0 });
  }

  const zipFileName = archiveFileName();
  const { bytes, totalBytes } = await buildZip(supabase, rows.slice(0, MAX_ARCHIVE_FILES), zipFileName);
  const selectedItems = rows.slice(0, MAX_ARCHIVE_FILES).filter(
    (item): item is ArchiveSource & { file_size_bytes: number } =>
      typeof item.file_size_bytes === 'number',
  );
  const { data: batchId, error: batchError } = await supabase.rpc('create_candidate_cv_archive_batch', {
    p_created_by: userId,
    p_cutoff_at: cutoffAt,
    p_zip_file_name: zipFileName,
    p_total_bytes: totalBytes,
    p_items: selectedItems.map((item) => ({
      candidate_message_id: item.id,
      file_size_bytes: item.file_size_bytes,
    })),
  });
  if (batchError) throw batchError;
  if (!batchId) throw new Error('Supabase did not return the created archive ID.');

  return zipResponse(
    bytes,
    zipFileName,
    String(batchId),
    rows.length > selectedItems.length || rows.length === 100,
  );
}

async function downloadPendingArchive(
  supabase: AdminSupabaseClient,
  batchId: string,
): Promise<Response> {
  const { data: batch, error: batchError } = await supabase
    .from('candidate_cv_archive_batches')
    .select('id, zip_file_name, status')
    .eq('id', batchId)
    .maybeSingle();
  if (batchError) throw batchError;
  if (!batch || batch.status !== 'prepared') {
    return jsonResponse({ error: 'Pending archive was not found.' }, 404);
  }

  const { data, error } = await supabase
    .from('candidate_cv_archive_items')
    .select('candidate_message_id, candidate_id, whatsapp_message_id, received_at, original_file_name, media_mime_type, media_storage_path, candidate_cv_storage_path, file_size_bytes')
    .eq('archive_batch_id', batchId)
    .order('received_at', { ascending: true });
  if (error) throw error;
  if (!data?.length) return jsonResponse({ error: 'Archive contains no CV records.' }, 409);

  const items = data.map((item) => ({
    id: String(item.candidate_message_id || item.whatsapp_message_id),
    candidate_id: String(item.candidate_id || ''),
    whatsapp_message_id: item.whatsapp_message_id,
    message_timestamp: item.received_at,
    message_type: 'document',
    media_mime_type: item.media_mime_type,
    media_file_name: item.original_file_name,
    media_storage_path: item.media_storage_path,
    candidate_cv_storage_path: item.candidate_cv_storage_path,
  })) as ArchiveSource[];
  const { bytes } = await buildZip(supabase, items, batch.zip_file_name);
  return zipResponse(bytes, batch.zip_file_name, batch.id, false);
}

async function confirmArchive(
  supabase: AdminSupabaseClient,
  batchId: string,
): Promise<Response> {
  const { data: batch, error: batchError } = await supabase
    .from('candidate_cv_archive_batches')
    .select('id, status, item_count')
    .eq('id', batchId)
    .maybeSingle();
  if (batchError) throw batchError;
  if (!batch || batch.status !== 'prepared') {
    return jsonResponse({ error: 'Pending archive was not found.' }, 404);
  }

  const { data: items, error: itemsError } = await supabase
    .from('candidate_cv_archive_items')
    .select('candidate_message_id, candidate_id, whatsapp_message_id, candidate_cv_storage_path, media_storage_path')
    .eq('archive_batch_id', batchId);
  if (itemsError) throw itemsError;
  if (!items?.length) return jsonResponse({ error: 'Archive contains no CV records.' }, 409);

  const chatPaths = [...new Set(items.map((item) => item.media_storage_path).filter((path): path is string => !!path))];
  const cvPaths = [...new Set(items.map((item) => item.candidate_cv_storage_path).filter((path): path is string => !!path))];
  if (chatPaths.length) {
    const { error } = await supabase.storage.from('candidate-chat-media').remove(chatPaths);
    if (error) throw error;
  }
  if (cvPaths.length) {
    const { error } = await supabase.storage.from('candidate-cvs').remove(cvPaths);
    if (error) throw error;
  }

  const { error: messageUpdateError } = await supabase
    .from('candidate_messages')
    .update({
      media_storage_path: null,
      candidate_cv_storage_path: null,
      cv_archived_at: new Date().toISOString(),
    })
    .eq('cv_archive_batch_id', batchId);
  if (messageUpdateError) throw messageUpdateError;

  for (const item of items) {
    if (!item.candidate_cv_storage_path || !item.candidate_id) continue;
    const { error } = await supabase
      .from('candidates')
      .update({ cv_storage_path: null })
      .eq('id', item.candidate_id)
      .eq('whatsapp_message_id', item.whatsapp_message_id)
      .eq('cv_storage_path', item.candidate_cv_storage_path);
    if (error) throw error;
  }

  const { error: batchUpdateError } = await supabase
    .from('candidate_cv_archive_batches')
    .update({ status: 'completed', completed_at: new Date().toISOString() })
    .eq('id', batchId)
    .eq('status', 'prepared');
  if (batchUpdateError) throw batchUpdateError;

  return jsonResponse({ success: true, removed: items.length, batchId });
}

Deno.serve(async (request: Request): Promise<Response> => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method !== 'POST') return jsonResponse({ error: 'Method not allowed.' }, 405);

  try {
    const auth = await authorize(request);
    if ('errorResponse' in auth) return auth.errorResponse;

    let body: unknown;
    try {
      body = await request.json();
    } catch (error) {
      if (error instanceof SyntaxError) return jsonResponse({ error: 'Invalid JSON body.' }, 400);
      throw error;
    }
    if (!body || typeof body !== 'object' || !('action' in body)) {
      return jsonResponse({ error: 'Archive action is required.' }, 400);
    }

    const action = body.action;
    if (action === 'list') return await listPendingBatches(auth.supabase);
    if (action === 'prepare') return await prepareArchive(auth.supabase, auth.userId);

    const batchId = 'batchId' in body && typeof body.batchId === 'string' ? body.batchId : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(batchId)) {
      return jsonResponse({ error: 'A valid archive batch ID is required.' }, 400);
    }
    if (action === 'download') return await downloadPendingArchive(auth.supabase, batchId);
    if (action === 'confirm') return await confirmArchive(auth.supabase, batchId);
    return jsonResponse({ error: 'Unsupported archive action.' }, 400);
  } catch (error) {
    console.error('Candidate CV archive action failed:', error);
    return jsonResponse({
      error: error instanceof Error ? error.message : 'Could not process the CV archive.',
    }, 500);
  }
});
