ALTER TABLE public.candidate_messages
    ADD COLUMN IF NOT EXISTS candidate_cv_storage_path TEXT,
    ADD COLUMN IF NOT EXISTS cv_archive_batch_id UUID,
    ADD COLUMN IF NOT EXISTS cv_archived_at TIMESTAMPTZ;

UPDATE public.candidate_messages
SET candidate_cv_storage_path = 'whatsapp/' || media_storage_path
WHERE candidate_cv_storage_path IS NULL
  AND direction = 'inbound'
  AND message_type IN ('document', 'image')
  AND media_mime_type IN (
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'image/jpeg',
      'image/png',
      'image/webp'
  )
  AND media_storage_path IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.candidate_cv_archive_batches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cutoff_at TIMESTAMPTZ NOT NULL,
    zip_file_name TEXT NOT NULL,
    item_count INTEGER NOT NULL CHECK (item_count > 0),
    total_bytes BIGINT NOT NULL CHECK (total_bytes > 0),
    status TEXT NOT NULL DEFAULT 'prepared'
        CHECK (status IN ('prepared', 'completed')),
    completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.candidate_cv_archive_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    archive_batch_id UUID NOT NULL
        REFERENCES public.candidate_cv_archive_batches(id) ON DELETE CASCADE,
    candidate_message_id UUID REFERENCES public.candidate_messages(id) ON DELETE SET NULL,
    candidate_id UUID REFERENCES public.candidates(id) ON DELETE SET NULL,
    whatsapp_message_id TEXT NOT NULL,
    received_at TIMESTAMPTZ NOT NULL,
    original_file_name TEXT NOT NULL,
    media_mime_type TEXT NOT NULL,
    media_storage_path TEXT,
    candidate_cv_storage_path TEXT,
    file_size_bytes BIGINT NOT NULL CHECK (file_size_bytes > 0),
    CONSTRAINT candidate_cv_archive_items_source_check
        CHECK (media_storage_path IS NOT NULL OR candidate_cv_storage_path IS NOT NULL),
    CONSTRAINT candidate_cv_archive_items_message_unique UNIQUE (candidate_message_id)
);

ALTER TABLE public.candidate_messages
    DROP CONSTRAINT IF EXISTS candidate_messages_cv_archive_batch_id_fkey,
    ADD CONSTRAINT candidate_messages_cv_archive_batch_id_fkey
        FOREIGN KEY (cv_archive_batch_id)
        REFERENCES public.candidate_cv_archive_batches(id)
        ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS candidate_messages_cv_archive_queue_idx
    ON public.candidate_messages (message_timestamp, id)
    WHERE direction = 'inbound'
      AND cv_archive_batch_id IS NULL
      AND media_id IS NOT NULL;

ALTER TABLE public.candidate_cv_archive_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.candidate_cv_archive_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS candidate_cv_archive_batches_hr_admin_select
    ON public.candidate_cv_archive_batches;
CREATE POLICY candidate_cv_archive_batches_hr_admin_select
    ON public.candidate_cv_archive_batches
    FOR SELECT
    TO authenticated
    USING (public.get_auth_role() IN ('hr', 'admin'));

DROP POLICY IF EXISTS candidate_cv_archive_items_hr_admin_select
    ON public.candidate_cv_archive_items;
CREATE POLICY candidate_cv_archive_items_hr_admin_select
    ON public.candidate_cv_archive_items
    FOR SELECT
    TO authenticated
    USING (public.get_auth_role() IN ('hr', 'admin'));

GRANT SELECT ON public.candidate_cv_archive_batches TO authenticated;
GRANT SELECT ON public.candidate_cv_archive_items TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON
    public.candidate_cv_archive_batches,
    public.candidate_cv_archive_items
TO service_role;

CREATE OR REPLACE VIEW public.candidate_cv_stats
WITH (security_invoker = true)
AS
SELECT
    candidate_id,
    COUNT(*)::INTEGER AS cv_received_count
FROM public.candidate_messages
WHERE direction = 'inbound'
  AND message_type IN ('document', 'image')
  AND media_mime_type IN (
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'image/jpeg',
      'image/png',
      'image/webp'
  )
  AND media_id IS NOT NULL
GROUP BY candidate_id;

GRANT SELECT ON public.candidate_cv_stats TO authenticated;

CREATE OR REPLACE FUNCTION public.create_candidate_cv_archive_batch(
    p_created_by UUID,
    p_cutoff_at TIMESTAMPTZ,
    p_zip_file_name TEXT,
    p_total_bytes BIGINT,
    p_items JSONB
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_batch_id UUID := gen_random_uuid();
    v_item RECORD;
    v_claimed INTEGER;
BEGIN
    IF jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'At least one CV is required to create an archive.';
    END IF;

    INSERT INTO public.candidate_cv_archive_batches (
        id,
        created_by,
        cutoff_at,
        zip_file_name,
        item_count,
        total_bytes
    )
    VALUES (
        v_batch_id,
        p_created_by,
        p_cutoff_at,
        p_zip_file_name,
        jsonb_array_length(p_items),
        p_total_bytes
    );

    FOR v_item IN
        SELECT *
        FROM jsonb_to_recordset(p_items) AS item(
            candidate_message_id UUID,
            file_size_bytes BIGINT
        )
    LOOP
        IF v_item.file_size_bytes IS NULL OR v_item.file_size_bytes <= 0 THEN
            RAISE EXCEPTION 'Archive item size must be greater than zero.';
        END IF;

        UPDATE public.candidate_messages
        SET cv_archive_batch_id = v_batch_id
        WHERE id = v_item.candidate_message_id
          AND direction = 'inbound'
          AND message_type IN ('document', 'image')
          AND media_mime_type IN (
              'application/pdf',
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              'image/jpeg',
              'image/png',
              'image/webp'
          )
          AND media_id IS NOT NULL
          AND message_timestamp < p_cutoff_at
          AND cv_archive_batch_id IS NULL;

        GET DIAGNOSTICS v_claimed = ROW_COUNT;
        IF v_claimed <> 1 THEN
            RAISE EXCEPTION 'A CV changed or was already claimed for an archive.';
        END IF;

        INSERT INTO public.candidate_cv_archive_items (
            archive_batch_id,
            candidate_message_id,
            candidate_id,
            whatsapp_message_id,
            received_at,
            original_file_name,
            media_mime_type,
            media_storage_path,
            candidate_cv_storage_path,
            file_size_bytes
        )
        SELECT
            v_batch_id,
            message.id,
            message.candidate_id,
            message.whatsapp_message_id,
            message.message_timestamp,
            COALESCE(message.media_file_name, 'cv'),
            message.media_mime_type,
            message.media_storage_path,
            message.candidate_cv_storage_path,
            v_item.file_size_bytes
        FROM public.candidate_messages AS message
        WHERE message.id = v_item.candidate_message_id;
    END LOOP;

    RETURN v_batch_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_candidate_cv_archive_batch(
    UUID, TIMESTAMPTZ, TEXT, BIGINT, JSONB
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_candidate_cv_archive_batch(
    UUID, TIMESTAMPTZ, TEXT, BIGINT, JSONB
) TO service_role;
