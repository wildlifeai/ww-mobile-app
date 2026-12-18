-- =============================================================================
-- PERFORMANCE INDEXES
-- =============================================================================
-- Purpose: Advanced performance optimizations for RLS, Logging, and complex joins
-- Note: Basic indexes (PK, FK, Unique) are defined in table files.
--       This file contains only additive performance tuning.
-- =============================================================================

-- 1. RLS PERFORMANCE
-- =============================================================================

-- CRITICAL: Covering index for user_roles permission checks
-- USED BY: ALL RLS policies via has_system_role(), has_organisation_role(), has_project_role()
-- PERFORMANCE: Enables index-only scan (5-10x faster than bitmap heap scan)
-- PATTERN: Covering index includes all columns needed by query (user_id, scope_type, scope_id, role)
create index if not exists idx_user_roles_lookup_covering
on public.user_roles (user_id, scope_type, scope_id, role)
where deleted_at is null and is_active = true;

-- EVIDENCE: Official Supabase pattern for system role lookups
create index if not exists idx_user_roles_system_ww_admin
on public.user_roles (user_id, role)
where scope_type = 'system' and role = 'ww_admin' and is_active = true and deleted_at is null;

-- CRITICAL: Organisation RLS performance indexes
create index if not exists idx_organisations_created_by
on public.organisations (created_by);

-- 2. DEPLOYMENT & ACCESS CONTROL
-- =============================================================================

-- NOTE: Deployment indexes (idx_deployments_project_id, idx_deployments_device_id)
-- are defined in 28_deployments.sql alongside the table definition.

-- Location index for geospatial queries (still valid)
create index if not exists idx_deployments_location
on deployments using gist (location);

-- 3. LOGGING PERFORMANCE (API LOGS)
-- =============================================================================
-- EVIDENCE: Context7 Supabase research - minimal indexes for high-write logging tables

-- CRITICAL Priority: Distributed tracing and session tracking
-- PATTERN: Partial indexes with WHERE clause for nullable UUIDs (30-50% smaller)
create index if not exists idx_api_logs_correlation_id
on public.api_logs (correlation_id)
where correlation_id is not null;

create index if not exists idx_api_logs_session_id
on public.api_logs (session_id)
where session_id is not null;

-- CRITICAL Priority: Time-series optimization for append-only logs
-- EVIDENCE: BRIN indexes are 10-100x smaller than B-tree for time-ordered data
-- PERFORMANCE: Perfect for log tables with natural time ordering
create index if not exists idx_api_logs_created_at_brin
on public.api_logs using brin (created_at);

-- HIGH Priority: RLS policy performance (user/org/project filtering)
create index if not exists idx_api_logs_user_id
on public.api_logs (user_id)
where user_id is not null;

create index if not exists idx_api_logs_organisation_id
on public.api_logs (organisation_id);

create index if not exists idx_api_logs_project_id
on public.api_logs (project_id)
where project_id is not null;

-- MEDIUM Priority: Log category filtering (error/warn/info/debug)
-- PATTERN: Partial index for non-null categorical data
create index if not exists idx_api_logs_log_category
on public.api_logs (log_category)
where log_category is not null;

-- Soft delete pattern index
create index if not exists idx_api_logs_deleted_at
on public.api_logs (deleted_at);

-- 4. BACKGROUND JOBS (API JOBS)
-- =============================================================================
-- The website reads api_jobs with the service role (#364): each user's Processing history on
-- every page view, newest first, and the open jobs for its batch queue, lease follow-up and
-- stale-job reaper. Finished jobs are kept 90 days (DATABASE_REFERENCE.md, Other tables).

-- Processing history: job_data->>'user_id' = ?, ORDER BY created_at DESC, id DESC
create index if not exists idx_api_jobs_user_created
on public.api_jobs ((job_data ->> 'user_id'), created_at desc, id desc);

-- Batch queue, lease follow-up, reaper and busy check: status IN ('queued', 'processing')
create index if not exists idx_api_jobs_open
on public.api_jobs (created_at)
where status in ('queued', 'processing');

-- Finished-job cleanup, every reaper tick (#487):
-- DELETE ... WHERE status IN (the three finished states) AND updated_at < now() - 90 days.
-- Partial, so the heartbeat and status writes to a running job never touch it. Lock rows
-- (status = 'lock') are read by id, so the primary key serves them.
create index if not exists idx_api_jobs_finished_updated
on public.api_jobs (updated_at)
where status in ('completed', 'completed_with_errors', 'failed');

-- Jobs of one kind, newest first (#489): whether a nightly job ran today, and the GPS rewrites
-- queued since a correction. job_data is stored out of line, so without the index each read
-- unpacks every job's data to find its kind.
create index if not exists idx_api_jobs_kind_created
on public.api_jobs ((job_data ->> 'kind'), created_at desc);

-- The jobs a Slurm job leased (#489), read on every lease claim and heartbeat. Partial: only a
-- job the GPU batch leased carries the key, so other jobs' writes never touch it.
create index if not exists idx_api_jobs_lease_slurm
on public.api_jobs ((job_data -> 'lease' ->> 'slurm_job_id'))
where (job_data -> 'lease' ->> 'slurm_job_id') is not null;
