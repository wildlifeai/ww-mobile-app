-- The hosting bill, typed by a system admin in NZ$ for each UTC month and line (#417). The
-- usage functions split each line across projects and users by a measure of their own:
-- s3_storage by the originals held at the month's end, aws_other by the photos uploaded in the
-- month, gpu by the GPU seconds measured; platform is not split. Only the amounts are stored:
-- every count is recomputed from dated rows when a month is viewed.
CREATE TABLE cost_months (
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  line text NOT NULL CHECK (line IN ('s3_storage', 'aws_other', 'gpu', 'platform')),
  amount_nzd numeric(12, 2) NOT NULL CHECK (amount_nzd >= 0),
  updated_by uuid DEFAULT auth.uid() REFERENCES auth.users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (month, line)
);

COMMENT ON TABLE cost_months IS 'Hosting bill per UTC month and line, in NZ$, typed by a ww_admin; the usage split of Admin > Usage reads it (#417). Estimates by usage share, no invoices.';
COMMENT ON COLUMN cost_months.month IS 'First day of the UTC month the amount is for.';
COMMENT ON COLUMN cost_months.line IS 's3_storage (split by originals held at the month''s end), aws_other (by photos uploaded in the month), gpu (by GPU seconds), platform (Supabase, Google Drive, dev, staging, Azure, Cloudflare, fixed plans; not split).';
COMMENT ON COLUMN cost_months.amount_nzd IS 'The month''s amount for the line, NZ$.';
COMMENT ON COLUMN cost_months.updated_by IS 'Who last typed it; NULL once that account is deleted.';

ALTER TABLE cost_months ENABLE ROW LEVEL SECURITY;

-- ww_admin only, through the policies (yyy_policies/97_cost_months.sql).
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cost_months TO authenticated;
GRANT ALL ON public.cost_months TO service_role;
