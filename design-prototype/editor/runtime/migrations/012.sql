-- Earlier workers did not pin the target before dispatch. Drain them before upgrading.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM card_generation_jobs WHERE state IN ('queued','processing')) THEN
    RAISE EXCEPTION 'Pause card intake and finish pending card jobs before migration 012';
  END IF;
END $$;

ALTER TABLE card_generation_jobs
  ADD COLUMN provider text CHECK (provider IN ('codex','ideogram','comfyui')),
  ADD COLUMN accepted_at bigint,
  ADD COLUMN cleanup_at bigint;

-- Only the old Codex bridge used the site's UUID as the provider ID.
UPDATE card_generation_jobs SET provider = CASE
  WHEN provider_id=id::text OR codex_profile IS NOT NULL THEN 'codex'
  WHEN provider_id IS NOT NULL THEN 'ideogram'
END WHERE provider_id IS NOT NULL OR codex_profile IS NOT NULL;
ALTER TABLE card_generation_jobs
  ADD CONSTRAINT card_provider_required CHECK (state NOT IN ('queued','processing') OR provider IS NOT NULL),
  ADD CONSTRAINT card_cleanup_ready CHECK (cleanup_at IS NULL OR (state='ready' AND provider='comfyui'));
CREATE INDEX card_cleanup_due ON card_generation_jobs (cleanup_at) WHERE cleanup_at IS NOT NULL;
CREATE INDEX card_provider_recent ON card_generation_jobs (provider,finished_at) WHERE finished_at IS NOT NULL;

-- A browser retry may arrive after later jobs have reused the same input hash.
CREATE TABLE card_portrait_requests (
  author text NOT NULL,
  request_id uuid NOT NULL,
  input_hash text NOT NULL,
  job_id uuid NOT NULL REFERENCES card_generation_jobs(id) ON DELETE CASCADE,
  PRIMARY KEY (author,request_id)
);

CREATE TABLE card_provider_health (
  provider text PRIMARY KEY,
  healthy boolean NOT NULL,
  checked_at bigint NOT NULL
);
