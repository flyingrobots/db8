-- db/rls.sql — RLS policies (M1 minimal)

alter table if exists rooms enable row level security;
alter table if exists participants enable row level security;
alter table if exists rounds enable row level security;
alter table if exists submissions enable row level security;
alter table if exists submissions force row level security;
-- Every nonce and hash a submission was stored under (#237). No policy: only
-- the owner and SECURITY DEFINER functions read it, so a hash cannot be
-- compared against a guess while the round is still blind.
alter table if exists submission_nonce_log enable row level security;
alter table if exists submission_nonce_log force row level security;
alter table if exists votes enable row level security;
alter table if exists admin_audit_log enable row level security;
alter table if exists admin_audit_log force row level security;
alter table if exists submission_flags enable row level security;
alter table if exists verification_verdicts enable row level security;
alter table if exists verification_verdicts force row level security;
alter table if exists final_votes enable row level security;
alter table if exists final_votes force row level security;
alter table if exists scores enable row level security;
alter table if exists scores force row level security;
alter table if exists reputation enable row level security;
alter table if exists reputation_tag enable row level security;
alter table if exists reputation_rounds_applied enable row level security;
alter table if exists reputation_rounds_applied force row level security;
alter table if exists score_nonces enable row level security;
alter table if exists score_nonces force row level security;
alter table if exists research_cache enable row level security;
alter table if exists research_usage enable row level security;
alter table if exists council_packets enable row level security;
alter table if exists council_syntheses enable row level security;
alter table if exists council_decisions enable row level security;
alter table if exists council_events enable row level security;
alter table if exists council_dispatches enable row level security;
alter table if exists council_artifacts enable row level security;
alter table if exists council_artifacts force row level security;

-- Minimal read policy on submissions:
--  - During 'submit': only the author can read their own row
--  - After 'published' or 'final': anyone can read (researchers, spectators)
drop policy if exists submissions_read_policy on submissions;
create policy submissions_read_policy on submissions
for select
using (
  (
    exists (
      select 1 from rounds r where r.id = submissions.round_id and r.phase in ('published', 'final')
    )
  )
  or
  submissions.author_id = db8_current_participant_id()
);

-- Deny writes by default (writes occur via service-role RPCs)
drop policy if exists submissions_no_write_policy on submissions;
create policy submissions_no_write_policy on submissions
for all to public
using (false)
with check (false);

-- Read-only policies for rooms, participants, rounds, votes (M1 minimal): allow SELECT to public
drop policy if exists rooms_read_policy on rooms;
create policy rooms_read_policy on rooms for select using (true);

-- Allow deletes in test databases for teardown helpers
drop policy if exists rooms_test_delete_policy on rooms;
create policy rooms_test_delete_policy on rooms
for delete to public
using (
  current_database() LIKE '%\_test' ESCAPE '\' OR current_database() LIKE 'test\_%' ESCAPE '\'
);

drop policy if exists participants_read_policy on participants;
create policy participants_read_policy on participants for select using (true);

drop policy if exists rounds_read_policy on rounds;
create policy rounds_read_policy on rounds for select using (true);

-- Allow round updates only in clearly test databases to support deterministic test helpers
drop policy if exists rounds_test_update_policy on rounds;
create policy rounds_test_update_policy on rounds
for update to public
using (
  current_database() LIKE '%\_test' ESCAPE '\' OR current_database() LIKE 'test\_%' ESCAPE '\'
)
with check (
  current_database() LIKE '%\_test' ESCAPE '\' OR current_database() LIKE 'test\_%' ESCAPE '\'
);

drop policy if exists rounds_test_delete_policy on rounds;
create policy rounds_test_delete_policy on rounds
for delete to public
using (
  current_database() LIKE '%\_test' ESCAPE '\' OR current_database() LIKE 'test\_%' ESCAPE '\'
);

-- Allow deletes in test databases for teardown helpers
drop policy if exists final_votes_test_delete_policy on final_votes;
create policy final_votes_test_delete_policy on final_votes
for delete to public
using (
  current_database() LIKE '%\_test' ESCAPE '\' OR current_database() LIKE 'test\_%' ESCAPE '\'
);

drop policy if exists scores_test_delete_policy on scores;
create policy scores_test_delete_policy on scores
for delete to public
using (
  current_database() LIKE '%\_test' ESCAPE '\' OR current_database() LIKE 'test\_%' ESCAPE '\'
);

drop policy if exists reputation_test_delete_policy on reputation;
create policy reputation_test_delete_policy on reputation
for delete to public
using (
  current_database() LIKE '%\_test' ESCAPE '\' OR current_database() LIKE 'test\_%' ESCAPE '\'
);

drop policy if exists reputation_tag_test_delete_policy on reputation_tag;
create policy reputation_tag_test_delete_policy on reputation_tag
for delete to public
using (
  current_database() LIKE '%\_test' ESCAPE '\' OR current_database() LIKE 'test\_%' ESCAPE '\'
);

drop policy if exists votes_read_policy on votes;
create policy votes_read_policy on votes for select using (true);

-- Admin audit log: deny by default; access should occur via privileged roles or service
drop policy if exists admin_audit_log_read_policy on admin_audit_log;
create policy admin_audit_log_read_policy on admin_audit_log for select using (false);

drop policy if exists admin_audit_log_no_write_policy on admin_audit_log;
create policy admin_audit_log_no_write_policy on admin_audit_log
for all to public
using (false)
with check (false);

-- Submission flags: visible for submissions only after publish; writes denied by default
drop policy if exists submission_flags_read_policy on submission_flags;
create policy submission_flags_read_policy on submission_flags
for select to public
using (
  exists (
    select 1
      from submissions s
      join rounds r on r.id = s.round_id
     where s.id = submission_flags.submission_id
       and r.phase = 'published'
  )
);

drop policy if exists submission_flags_no_write_policy on submission_flags;
create policy submission_flags_no_write_policy on submission_flags
for all to public
using (false)
with check (false);

-- Verification verdicts: readable after publish, or by the reporting participant
drop policy if exists verification_verdicts_read_policy on verification_verdicts;
create policy verification_verdicts_read_policy on verification_verdicts
for select to public
using (
  (
    exists (
      select 1
        from rounds r
       where r.id = verification_verdicts.round_id
         and r.phase in ('published','final')
    )
  )
  or verification_verdicts.reporter_id = db8_current_participant_id()
);

-- Deny writes by default; writes occur via SECURITY DEFINER RPC
drop policy if exists verification_verdicts_no_write_policy on verification_verdicts;
create policy verification_verdicts_no_write_policy on verification_verdicts
for all to public
using (false)
with check (false);

-- Final votes: readable by voter, or by anyone after publish/final
drop policy if exists final_votes_read_policy on final_votes;
create policy final_votes_read_policy on final_votes
for select to public
using (
  (
    exists (
      select 1
        from rounds r
       where r.id = final_votes.round_id
         and r.phase in ('published','final')
    )
  )
  or final_votes.voter_id = db8_current_participant_id()
);

drop policy if exists final_votes_no_write_policy on final_votes;
create policy final_votes_no_write_policy on final_votes
for all to public
using (false)
with check (false);

-- Scores: readable by the judge who cast it, or by anyone after round is final
drop policy if exists scores_read_policy on scores;
create policy scores_read_policy on scores
for select to public
using (
  (
    exists (
      select 1
        from rounds r
       where r.id = scores.round_id
         and r.phase = 'final'
    )
  )
  or scores.judge_id = db8_current_participant_id()
);

drop policy if exists scores_no_write_policy on scores;
create policy scores_no_write_policy on scores
for all to public
using (false)
with check (false);

-- Reputation: always readable by anyone
drop policy if exists reputation_read_policy on reputation;
create policy reputation_read_policy on reputation for select using (true);

drop policy if exists reputation_no_write_policy on reputation;
create policy reputation_no_write_policy on reputation
for all to public
using (false)
with check (false);

-- Reputation Tag: always readable by anyone
drop policy if exists reputation_tag_read_policy on reputation_tag;
create policy reputation_tag_read_policy on reputation_tag for select using (true);

drop policy if exists reputation_tag_no_write_policy on reputation_tag;
create policy reputation_tag_no_write_policy on reputation_tag
for all to public
using (false)
with check (false);

-- Reputation rounds applied: written only by reputation_update_round (SECURITY
-- DEFINER); no direct access.
drop policy if exists reputation_rounds_applied_no_access_policy on reputation_rounds_applied;
create policy reputation_rounds_applied_no_access_policy on reputation_rounds_applied
for all to public
using (false)
with check (false);

drop policy if exists score_nonces_no_access_policy on score_nonces;
create policy score_nonces_no_access_policy on score_nonces
for all to public
using (false)
with check (false);

-- Research Cache: readable by anyone
drop policy if exists research_cache_read_policy on research_cache;
create policy research_cache_read_policy on research_cache for select using (true);

drop policy if exists research_cache_no_write_policy on research_cache;
create policy research_cache_no_write_policy on research_cache
for all to public
using (false)
with check (false);

-- Research Usage: readable by anyone
drop policy if exists research_usage_read_policy on research_usage;
create policy research_usage_read_policy on research_usage for select using (true);

drop policy if exists research_usage_no_write_policy on research_usage;
create policy research_usage_no_write_policy on research_usage
for all to public
using (false)
with check (false);

-- Council artifacts: unpublished confidential artifacts are visible only to their author
drop policy if exists council_artifacts_read_policy on council_artifacts;
create policy council_artifacts_read_policy on council_artifacts
for select to public
using (
  (NOT confidential_until_published)
  or exists (
    select 1 from rounds r
     where r.id = council_artifacts.round_id
       and r.phase in ('published','final')
  )
  or council_artifacts.author_id = db8_current_participant_id()
);

drop policy if exists council_artifacts_no_write_policy on council_artifacts;
create policy council_artifacts_no_write_policy on council_artifacts
for all to public
using (false)
with check (false);

drop policy if exists council_packets_read_policy on council_packets;
create policy council_packets_read_policy on council_packets for select using (true);

drop policy if exists council_syntheses_read_policy on council_syntheses;
create policy council_syntheses_read_policy on council_syntheses for select using (true);

drop policy if exists council_decisions_read_policy on council_decisions;
create policy council_decisions_read_policy on council_decisions for select using (true);

drop policy if exists council_events_read_policy on council_events;
create policy council_events_read_policy on council_events for select using (true);

drop policy if exists council_dispatches_read_policy on council_dispatches;
create policy council_dispatches_read_policy on council_dispatches for select using (true);

-- ============================================================================
-- Non-superuser application role (db8_app) with NOBYPASSRLS (#208)
-- ============================================================================
-- The API and watcher connect as db8_app (never postgres superuser) so Postgres
-- enforces FORCE ROW LEVEL SECURITY on submissions, council_artifacts,
-- verification_verdicts, final_votes, scores, and admin_audit_log directly.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'db8_app') THEN
    CREATE ROLE db8_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSE
    ALTER ROLE db8_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $$;

-- Non-confidential coordination tables permit db8_app write operations via RLS policies
drop policy if exists rooms_app_write_policy on rooms;
create policy rooms_app_write_policy on rooms for all to db8_app using (true) with check (true);

drop policy if exists rounds_app_write_policy on rounds;
create policy rounds_app_write_policy on rounds for all to db8_app using (true) with check (true);

drop policy if exists participants_app_write_policy on participants;
create policy participants_app_write_policy on participants for all to db8_app using (true) with check (true);

drop policy if exists council_packets_app_write_policy on council_packets;
create policy council_packets_app_write_policy on council_packets for all to db8_app using (true) with check (true);

drop policy if exists council_syntheses_app_write_policy on council_syntheses;
create policy council_syntheses_app_write_policy on council_syntheses for all to db8_app using (true) with check (true);

drop policy if exists council_decisions_app_write_policy on council_decisions;
create policy council_decisions_app_write_policy on council_decisions for all to db8_app using (true) with check (true);

drop policy if exists council_events_app_write_policy on council_events;
create policy council_events_app_write_policy on council_events for all to db8_app using (true) with check (true);

drop policy if exists council_dispatches_app_write_policy on council_dispatches;
create policy council_dispatches_app_write_policy on council_dispatches for all to db8_app using (true) with check (true);

-- Least-privilege grants for db8_app
GRANT USAGE ON SCHEMA public TO db8_app;

-- Read-only on RLS-protected sensitive tables (writes MUST go through SECURITY DEFINER RPCs)
GRANT SELECT ON
  submissions,
  submission_flags,
  votes,
  final_votes,
  verification_verdicts,
  scores,
  reputation,
  reputation_tag,
  research_cache,
  research_usage,
  journals,
  council_artifacts
TO db8_app;

-- Read/write on non-confidential coordination tables + event sequence
GRANT SELECT, INSERT, UPDATE ON
  rooms,
  rounds,
  participants,
  council_packets,
  council_syntheses,
  council_decisions,
  council_events,
  council_dispatches
TO db8_app;

GRANT USAGE, SELECT ON SEQUENCE council_events_seq_seq TO db8_app;

-- Read access to all security_invoker views
GRANT SELECT ON
  view_current_round,
  view_continue_tally,
  submissions_view,
  votes_view,
  participants_view,
  rooms_view,
  rounds_view,
  submissions_with_flags_view,
  view_final_tally,
  verification_verdicts_view,
  view_score_aggregates,
  view_unsigned_published_rounds
TO db8_app;

-- Execute access on application RPC functions
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO db8_app;
REVOKE EXECUTE ON FUNCTION scores_upgrade_unique_key() FROM db8_app;

-- Performance note: submissions_read_policy references rounds(id, phase).
-- Ensure an index exists on rounds to support this predicate. Consider materializing
-- round phase on submissions or exposing read via a view for larger datasets.
