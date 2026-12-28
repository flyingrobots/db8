-- db/schema.sql — Minimal M1 schema for idempotent submissions and votes
-- Requires: Postgres 13+ (tested on 16 in CI)

-- UUID generation
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pgmq CASCADE;

-- Helper: current participant id from session (set via set_config('db8.participant_id', uuid, false))
create or replace function db8_current_participant_id()
returns uuid language sql stable as $$
  select nullif(current_setting('db8.participant_id', true), '')::uuid
$$;

-- Rooms and Rounds (minimal M1)
CREATE TABLE IF NOT EXISTS rooms (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title       text,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('init','active','closed')),
  config      jsonb NOT NULL DEFAULT '{}'::jsonb,
  client_nonce  text UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS rounds (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id                   uuid        NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  idx                       integer     NOT NULL DEFAULT 0,
  phase                     text        NOT NULL DEFAULT 'submit' CHECK (phase IN ('submit','published','final')),
  submit_deadline_unix      bigint      NOT NULL DEFAULT 0,
  published_at_unix         bigint,
  continue_vote_close_unix  bigint,
  round_kind                text        NOT NULL DEFAULT 'standard',
  missing_participants      jsonb       NOT NULL DEFAULT '[]'::jsonb,
  UNIQUE (room_id, idx)
);

ALTER TABLE rounds ADD COLUMN IF NOT EXISTS round_kind text NOT NULL DEFAULT 'standard';
ALTER TABLE rounds ADD COLUMN IF NOT EXISTS missing_participants jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_rounds_room_idx ON rounds (room_id, idx DESC);
-- Support RLS policy predicate on rounds(id, phase)
CREATE INDEX IF NOT EXISTS idx_rounds_id_phase ON rounds (id, phase);

-- Participants: seeded roster for each room; referenced by submissions and votes
CREATE TABLE IF NOT EXISTS participants (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id            uuid        NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  anon_name          text        NOT NULL,
  role               text        NOT NULL DEFAULT 'debater' CHECK (role IN ('debater','host','judge','moderator')),
  jwt_sub            text,
  ssh_fingerprint    text,
  display_name       text,
  rex_session_id     text,
  rex_window_id      text,
  rex_pane_id        text,
  rex_label          text,
  connection_status  text        NOT NULL DEFAULT 'active',
  status_reason      text,
  last_seen_at       timestamptz,
  last_ack_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, anon_name)
);

ALTER TABLE participants ADD COLUMN IF NOT EXISTS display_name text;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS rex_session_id text;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS rex_window_id text;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS rex_pane_id text;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS rex_label text;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS connection_status text NOT NULL DEFAULT 'active';
ALTER TABLE participants ADD COLUMN IF NOT EXISTS status_reason text;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS last_seen_at timestamptz;
ALTER TABLE participants ADD COLUMN IF NOT EXISTS last_ack_at timestamptz;

-- Upgrade existing role check constraint to permit 'moderator' alongside debater/host/judge
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'participants'::regclass
       AND conname = 'participants_role_check'
       AND pg_get_constraintdef(oid) NOT LIKE '%moderator%'
  ) THEN
    ALTER TABLE participants DROP CONSTRAINT participants_role_check;
    ALTER TABLE participants
      ADD CONSTRAINT participants_role_check
      CHECK (role IN ('debater','host','judge','moderator'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_participants_room ON participants (room_id);

-- Enforce normalized fingerprint format when present: 'sha256:<64 hex>' or plain 64-hex
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'participants' AND c.conname = 'chk_participants_ssh_fingerprint_format'
  ) THEN
    ALTER TABLE participants
      ADD CONSTRAINT chk_participants_ssh_fingerprint_format
      CHECK (
        ssh_fingerprint IS NULL OR
        ssh_fingerprint ~ '^(sha256:)?[0-9a-f]{64}$'
      );
  END IF;
END $$;

-- Submissions: idempotent by (round_id, author_id, client_nonce)
CREATE TABLE IF NOT EXISTS submissions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id            uuid        NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  author_id           uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  content             text        NOT NULL,
  claims              jsonb       NOT NULL DEFAULT '[]'::jsonb,
  citations           jsonb       NOT NULL DEFAULT '[]'::jsonb,
  status              text        NOT NULL DEFAULT 'submitted',
  submitted_at        timestamptz NOT NULL DEFAULT now(),
  canonical_sha256    char(64)    NOT NULL CHECK (canonical_sha256 ~ '^[0-9a-f]{64}$'),
  signature_kind      text,
  signature_b64       text,
  signer_fingerprint  text,
  jwt_sub             text,
  client_nonce        text        NOT NULL,
  -- Bumped each time a resubmission replaces the document.
  version             integer     NOT NULL DEFAULT 1,
  -- Set only by the upgrade below, on an older duplicate in a round that had
  -- already published: that row is in a signed journal, so it is kept.
  legacy_duplicate    boolean     NOT NULL DEFAULT false
);

ALTER TABLE submissions ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS legacy_duplicate boolean NOT NULL DEFAULT false;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS submission_kind text NOT NULL DEFAULT 'standard';
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS structured_body jsonb;

-- Every nonce a submission was stored under. A retry of a superseded nonce is
-- recognised and refused instead of overwriting the newer document (#237).
CREATE TABLE IF NOT EXISTS submission_nonce_log (
  submission_id     uuid        NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
  client_nonce      text        NOT NULL,
  canonical_sha256  char(64)    NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (submission_id, client_nonce)
);

-- Upgrade path for databases carrying the nonce in the key (#237).
-- A round still in submit was never published, so its older drafts are dropped
-- and the newest kept. A round that has published keeps every row, because its
-- transcript is signed in a journal; older duplicates there are only marked.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'submissions'::regclass
       AND contype = 'u'
       AND pg_get_constraintdef(oid) = 'UNIQUE (round_id, author_id, client_nonce)'
  ) THEN
    LOCK TABLE submissions IN ACCESS EXCLUSIVE MODE;
    -- Carry each dropped draft's nonce over to the draft that survives, before
    -- the delete cascades its log rows away. Otherwise a delayed retry of a
    -- dropped nonce would pass the superseded check and replace the newer draft.
    INSERT INTO submission_nonce_log (submission_id, client_nonce, canonical_sha256)
    SELECT keep.id, s.client_nonce, s.canonical_sha256
      FROM submissions s
      JOIN rounds r ON r.id = s.round_id AND r.phase = 'submit'
      JOIN LATERAL (
        SELECT n.id FROM submissions n
         WHERE n.round_id = s.round_id AND n.author_id = s.author_id
         ORDER BY n.submitted_at DESC, n.id DESC
         LIMIT 1
      ) keep ON keep.id <> s.id
    ON CONFLICT DO NOTHING;
    DELETE FROM submissions s
     USING rounds r
     WHERE r.id = s.round_id AND r.phase = 'submit'
       AND EXISTS (
         SELECT 1 FROM submissions newer
          WHERE newer.round_id = s.round_id
            AND newer.author_id = s.author_id
            AND (newer.submitted_at, newer.id) > (s.submitted_at, s.id)
       );
    UPDATE submissions s
       SET legacy_duplicate = true
      FROM rounds r
     WHERE r.id = s.round_id AND r.phase <> 'submit'
       AND EXISTS (
         SELECT 1 FROM submissions newer
          WHERE newer.round_id = s.round_id
            AND newer.author_id = s.author_id
            AND (newer.submitted_at, newer.id) > (s.submitted_at, s.id)
       );
    ALTER TABLE submissions
      DROP CONSTRAINT submissions_round_id_author_id_client_nonce_key;
  END IF;
END $$;

-- One current submission per participant per round (#237). Partial, so the
-- marked legacy rows above can stay.
CREATE UNIQUE INDEX IF NOT EXISTS submissions_one_per_author_round
  ON submissions (round_id, author_id) WHERE NOT legacy_duplicate;

INSERT INTO submission_nonce_log (submission_id, client_nonce, canonical_sha256)
SELECT id, client_nonce, canonical_sha256 FROM submissions
ON CONFLICT DO NOTHING;

-- Votes: idempotent by (round_id, voter_id, kind, client_nonce)
CREATE TABLE IF NOT EXISTS votes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id      uuid        NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  voter_id      uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  kind          text        NOT NULL CHECK (kind IN ('continue')),
  ballot        jsonb       NOT NULL DEFAULT '{}'::jsonb,
  client_nonce  text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- One ballot per voter per round and kind (#227). With the nonce in the key, a
  -- voter sending N ballots under N fresh nonces was counted N times, and one
  -- participant could decide whether the debate continues. Same fix as
  -- final_votes below.
  UNIQUE (round_id, voter_id, kind)
);

-- Upgrade path for databases carrying the nonce in the key: keep each voter's
-- newest ballot, the one a revising voter meant to stand.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'votes'::regclass
       AND contype = 'u'
       AND pg_get_constraintdef(oid) = 'UNIQUE (round_id, voter_id, kind, client_nonce)'
  ) THEN
    -- Exclusive against writers too, as for final_votes: a fresh-nonce ballot
    -- committed between the DELETE and ADD CONSTRAINT would roll the upgrade back.
    LOCK TABLE votes IN ACCESS EXCLUSIVE MODE;
    DELETE FROM votes v
     WHERE EXISTS (
       SELECT 1 FROM votes newer
        WHERE newer.round_id = v.round_id
          AND newer.voter_id = v.voter_id
          AND newer.kind = v.kind
          AND (newer.created_at, newer.id) > (v.created_at, v.id)
     );
    ALTER TABLE votes
      DROP CONSTRAINT votes_round_id_voter_id_kind_client_nonce_key;
    ALTER TABLE votes
      ADD CONSTRAINT votes_round_id_voter_id_kind_key UNIQUE (round_id, voter_id, kind);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_votes_round_kind ON votes (round_id, kind);

-- Final votes (M4): approval + optional ranked tie-break
CREATE TABLE IF NOT EXISTS final_votes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id      uuid        NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  voter_id      uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  approval      boolean     NOT NULL, -- true if approves of the round/result
  ranking       jsonb       DEFAULT '[]'::jsonb, -- optional ranked list of participant ids
  client_nonce  text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- One ballot per voter per round. The nonce is deliberately NOT part of this
  -- key: with it, a voter resubmitting under a fresh nonce inserted a second row
  -- and view_final_tally counted both.
  UNIQUE (round_id, voter_id)
);

-- Upgrade path for databases carrying the nonce in the key. Duplicates are
-- collapsed to the most recent ballot per voter, which is the one a revising
-- voter meant to stand.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'final_votes'::regclass
       AND contype = 'u'
       AND pg_get_constraintdef(oid) = 'UNIQUE (round_id, voter_id, client_nonce)'
  ) THEN
    -- Against writers, not just other readers. DELETE takes ROW EXCLUSIVE, which
    -- stays compatible with concurrent INSERTs: a fresh-nonce ballot uncommitted
    -- during the delete's snapshot could commit before ADD CONSTRAINT takes its
    -- exclusive lock, leaving a duplicate pair and rolling back the upgrade.
    LOCK TABLE final_votes IN ACCESS EXCLUSIVE MODE;
    DELETE FROM final_votes f
     WHERE EXISTS (
       SELECT 1 FROM final_votes newer
        WHERE newer.round_id = f.round_id
          AND newer.voter_id = f.voter_id
          AND (newer.created_at, newer.id) > (f.created_at, f.id)
     );
    ALTER TABLE final_votes
      DROP CONSTRAINT final_votes_round_id_voter_id_client_nonce_key;
    ALTER TABLE final_votes
      ADD CONSTRAINT final_votes_round_id_voter_id_key UNIQUE (round_id, voter_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_final_votes_round ON final_votes (round_id);

-- Scoring (M5): per-judge rubric inputs
CREATE TABLE IF NOT EXISTS scores (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id        uuid        NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  judge_id        uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  participant_id  uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  e               integer     NOT NULL CHECK (e >= 0 AND e <= 100), -- Evidence
  r               integer     NOT NULL CHECK (r >= 0 AND r <= 100), -- Reasoning
  c               integer     NOT NULL CHECK (c >= 0 AND c <= 100), -- Clarity
  v               integer     NOT NULL CHECK (v >= 0 AND v <= 100), -- Validity
  y               integer     NOT NULL CHECK (y >= 0 AND y <= 100), -- Yield
  client_nonce    text        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- One score per judge per participant per round. The nonce is deliberately
  -- NOT part of this key, for the same reason it was removed from final_votes:
  -- with it, a judge resubmitting under a fresh nonce inserted a second row and
  -- view_score_aggregates averaged both and counted them as two judges.
  UNIQUE (round_id, judge_id, participant_id)
);

-- Every nonce a judge has scored a participant under. score_submit treats a
-- nonce seen before as a retry of a request it already applied and changes
-- nothing. Keeping only the latest nonce on the score row was not enough: a
-- delayed retry of an earlier revision then overwrote a later one.
CREATE TABLE IF NOT EXISTS score_nonces (
  round_id        uuid        NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  judge_id        uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  participant_id  uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  client_nonce    text        NOT NULL,
  PRIMARY KEY (round_id, judge_id, participant_id, client_nonce)
);

-- Nonces of scores stored before score_nonces existed. This runs before the
-- key upgrade below, which deletes older scores; their nonces stay known.
INSERT INTO score_nonces (round_id, judge_id, participant_id, client_nonce)
SELECT round_id, judge_id, participant_id, client_nonce FROM scores
ON CONFLICT DO NOTHING;

-- Upgrade path for databases created before the nonce left the scores key.
-- Same shape as the final_votes upgrade above and for the same reasons: an
-- ACCESS EXCLUSIVE lock so a concurrent insert cannot slip a duplicate in
-- between the delete and the constraint. Only identical scores are collapsed;
-- differing ones are refused (see below).
-- A function so that db/test can run it against a legacy table.
CREATE OR REPLACE FUNCTION scores_upgrade_unique_key() RETURNS void
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_ambiguous integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'scores'::regclass
       AND contype = 'u'
       AND pg_get_constraintdef(oid) = 'UNIQUE (round_id, judge_id, participant_id, client_nonce)'
  ) THEN
    RETURN;
  END IF;
  LOCK TABLE scores IN ACCESS EXCLUSIVE MODE;
  -- Legacy rows carry no reliable revision order. Rows from one transaction
  -- share now(), the random id says nothing about order, and the old
  -- score_submit updated a row on a nonce conflict without touching
  -- created_at, so the newest created_at need not hold the latest values.
  -- Rows with identical values collapse to one; when the rows of one key
  -- differ, refuse and let an operator choose rather than guess.
  SELECT count(*) INTO v_ambiguous FROM (
    SELECT 1 FROM scores s
     GROUP BY s.round_id, s.judge_id, s.participant_id
    HAVING count(DISTINCT (s.e, s.r, s.c, s.v, s.y)) > 1
  ) differing;
  IF v_ambiguous > 0 THEN
    RAISE EXCEPTION 'scores_upgrade_ambiguous: % (round, judge, participant) with differing scores', v_ambiguous
      USING HINT = 'Delete all but the intended score of each, then apply schema.sql again.';
  END IF;
  -- Record every row's nonce before the older rows go, so a delayed retry of a
  -- deleted revision is still a retry and cannot overwrite the kept score.
  INSERT INTO score_nonces (round_id, judge_id, participant_id, client_nonce)
  SELECT round_id, judge_id, participant_id, client_nonce FROM scores
  ON CONFLICT DO NOTHING;
  DELETE FROM scores s
   WHERE EXISTS (
     SELECT 1 FROM scores newer
      WHERE newer.round_id = s.round_id
        AND newer.judge_id = s.judge_id
        AND newer.participant_id = s.participant_id
        AND (newer.created_at, newer.id) > (s.created_at, s.id)
   );
  ALTER TABLE scores
    DROP CONSTRAINT scores_round_id_judge_id_participant_id_client_nonce_key;
  ALTER TABLE scores
    ADD CONSTRAINT scores_round_id_judge_id_participant_id_key
    UNIQUE (round_id, judge_id, participant_id);
END;
$$;
REVOKE ALL ON FUNCTION scores_upgrade_unique_key() FROM PUBLIC;
SELECT scores_upgrade_unique_key();

CREATE INDEX IF NOT EXISTS idx_scores_round ON scores (round_id);
CREATE INDEX IF NOT EXISTS idx_scores_participant ON scores (participant_id);

-- Reputation (M5): Elo ratings
CREATE TABLE IF NOT EXISTS reputation (
  participant_id  uuid        PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
  elo             float       NOT NULL DEFAULT 1200.0,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS reputation_tag (
  participant_id  uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  tag             text        NOT NULL,
  elo             float       NOT NULL DEFAULT 1200.0,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (participant_id, tag)
);

-- Rounds whose Elo deltas reputation_update_round has applied. A second call for
-- the same round (a retry after a lost answer, #257) changes nothing.
CREATE TABLE IF NOT EXISTS reputation_rounds_applied (
  round_id    uuid        PRIMARY KEY REFERENCES rounds(id) ON DELETE CASCADE,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- Research Cache (M6)
CREATE TABLE IF NOT EXISTS research_cache (
  url_hash     char(64)    PRIMARY KEY CHECK (url_hash ~ '^[0-9a-f]{64}$'),
  url          text        NOT NULL,
  snapshot     jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Research Usage (M6): track quotas per round
CREATE TABLE IF NOT EXISTS research_usage (
  room_id      uuid        NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  round_id     uuid        NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  fetch_count  integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (room_id, round_id)
);

-- Submission flags: allow participants/moderators/viewers to report content
CREATE TABLE IF NOT EXISTS submission_flags (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id  uuid        NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
  reporter_id    text        NOT NULL,
  reporter_role  text        NOT NULL,
  reason         text        NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (submission_id, reporter_id)
);

CREATE INDEX IF NOT EXISTS idx_submission_flags_submission ON submission_flags (submission_id);

-- Future M1/M2: rooms/rounds tables, RLS policies, and RPCs

-- Submission nonces (M2): server-issued, single-use tokens for submissions
CREATE TABLE IF NOT EXISTS submission_nonces (
  round_id    uuid        NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  author_id   uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  nonce       text        NOT NULL,
  issued_at   timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz,
  consumed_at timestamptz,
  PRIMARY KEY (round_id, author_id, nonce)
);

CREATE INDEX IF NOT EXISTS idx_submission_nonces_author ON submission_nonces (author_id);

-- Journals: per-round chain hash + signature + core (JSON)
CREATE TABLE IF NOT EXISTS journals (
  room_id    uuid        NOT NULL,
  round_idx  integer     NOT NULL,
  hash       char(64)    NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  signature  jsonb       NOT NULL,
  core       jsonb       NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, round_idx)
);

CREATE INDEX IF NOT EXISTS idx_journals_room_time ON journals(room_id, round_idx DESC);

-- Admin audit log: partitioned by time, constrained values, and secure by default
-- Note: recreated here to add constraints, indexes, and partitioning. Safe in dev/CI.
DROP TABLE IF EXISTS admin_audit_log CASCADE;

CREATE TABLE admin_audit_log (
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  action        text        NOT NULL,
  entity_type   text        NOT NULL,
  entity_id     uuid        NOT NULL,
  -- Deliberately no foreign key. An audit log is a historical record and must
  -- survive deletion of the participant it names. A FK with ON DELETE SET NULL
  -- also contradicts admin_audit_actor_oneof_ck below: nulling actor_id leaves
  -- both actor columns null, the check rejects the update, and the delete
  -- fails — so any participant who had ever been audited could never be removed.
  actor_id      uuid,
  system_actor  text,
  actor_context jsonb       NOT NULL DEFAULT '{}'::jsonb,
  details       jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- Prevent typos in action and entity_type (lightweight instead of enums to avoid migrations churn)
  CONSTRAINT admin_audit_action_ck
    CHECK (action IN (
      'create','update','delete','publish','open_next','vote','flag','login','logout','config','rls','rpc'
    )),
  CONSTRAINT admin_audit_entity_type_ck
    CHECK (entity_type IN (
      'room','round','submission','vote','participant','flag','system'
    )),
  -- Exactly one of actor_id or system_actor must be set
  CONSTRAINT admin_audit_actor_oneof_ck
    CHECK ((actor_id IS NOT NULL AND system_actor IS NULL)
        OR (actor_id IS NULL AND system_actor IS NOT NULL)),
  PRIMARY KEY (created_at, id)
)
PARTITION BY RANGE (created_at);

-- Default catch-all partition (rotate monthly if/when volume warrants)
CREATE TABLE IF NOT EXISTS admin_audit_log_default PARTITION OF admin_audit_log
  FOR VALUES FROM (MINVALUE) TO (MAXVALUE);

-- Indexes for common filters and recency access
CREATE INDEX IF NOT EXISTS idx_admin_audit_entity ON admin_audit_log (entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_created_at_desc ON admin_audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_actor_time ON admin_audit_log (actor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_admin_audit_id ON admin_audit_log (id);

COMMENT ON TABLE admin_audit_log IS 'Administrative audit log; RLS locked down. Writes via privileged service only.';
COMMENT ON COLUMN admin_audit_log.actor_context IS 'Additional context about actor (e.g., IP, UA), JSON';

-- M3: Verification verdicts (per-claim/per-submission)
-- Records fact-check style verdicts from reporters (judges/hosts) about a submission
CREATE TABLE IF NOT EXISTS verification_verdicts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  round_id       uuid NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  submission_id  uuid NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
  reporter_id    uuid NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  claim_id       text,
  -- Which node of the claim term this verdict rules on ('$', '$.body', …).
  -- NULL means the claim as a whole. Without it, "the source does not say
  -- that" and "the source says it and is wrong" collapse into one row.
  claim_path     text,
  verdict        text NOT NULL CHECK (verdict IN ('true','false','unclear','needs_work')),
  rationale      text,
  client_nonce   text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE verification_verdicts ADD COLUMN IF NOT EXISTS claim_path text;

-- Idempotency: include client_nonce to allow multiple rows for the same tuple when nonce differs
-- Drop legacy unique if present to avoid conflicts
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname='ux_verification_verdicts_unique') THEN
    EXECUTE 'DROP INDEX IF EXISTS ux_verification_verdicts_unique';
  END IF;
END $$;

-- New uniqueness covers (round, reporter, submission, claim-coalesced,
-- claim_path-coalesced, client_nonce). The new key is strictly narrower than
-- the dropped one, so no existing row can violate it.
--
-- NOTE on live deployments: DROP INDEX takes ACCESS EXCLUSIVE and the
-- non-concurrent CREATE blocks writes to verification_verdicts until it
-- finishes. Invisible on a small table, a stall on a busy round. To apply this
-- against live traffic, build the new index with CREATE UNIQUE INDEX
-- CONCURRENTLY outside a transaction first, then drop the old one. It is left
-- non-concurrent here because this file is the bootstrap schema and
-- CONCURRENTLY cannot run inside the transaction that applies it.
DROP INDEX IF EXISTS ux_verification_verdicts_unique_nonce;
CREATE UNIQUE INDEX IF NOT EXISTS ux_verification_verdicts_unique_path
  ON verification_verdicts (
    round_id, reporter_id, submission_id,
    coalesce(claim_id, ''), coalesce(claim_path, ''),
    (COALESCE(NULLIF(client_nonce, ''), ''))
  );

CREATE INDEX IF NOT EXISTS idx_verification_verdicts_round ON verification_verdicts (round_id);
CREATE INDEX IF NOT EXISTS idx_verification_verdicts_submission ON verification_verdicts (submission_id);
CREATE INDEX IF NOT EXISTS idx_verification_verdicts_reporter ON verification_verdicts (reporter_id);

-- Orchestrator Heartbeat (M7)
CREATE TABLE IF NOT EXISTS orchestrator_heartbeat (
  id            text        PRIMARY KEY,
  last_seen_at  timestamptz NOT NULL DEFAULT now()
);

-- ============================================================================
-- Autonomous Research Council tables (single source of truth in Postgres)
-- ============================================================================

-- Frozen common research packet per council room (immutable once inserted)
CREATE TABLE IF NOT EXISTS council_packets (
  room_id          uuid        PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  research_question text       NOT NULL,
  packet_text      text        NOT NULL,
  content_sha256   char(64)    NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  source_revisions jsonb       NOT NULL DEFAULT '[]'::jsonb,
  frozen_by        uuid        REFERENCES participants(id) ON DELETE SET NULL,
  frozen_at        timestamptz NOT NULL DEFAULT now()
);

-- Candidate synthesis designs preserving surviving arguments, rejected alternatives,
-- minority opinions, unresolved disagreements, supporting evidence, and provenance.
CREATE TABLE IF NOT EXISTS council_syntheses (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id                   uuid        NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  round_id                  uuid        NOT NULL REFERENCES rounds(id) ON DELETE CASCADE,
  author_id                 uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  revision                  integer     NOT NULL DEFAULT 1,
  candidate_design          text        NOT NULL,
  surviving_arguments       jsonb       NOT NULL DEFAULT '[]'::jsonb,
  rejected_alternatives     jsonb       NOT NULL DEFAULT '[]'::jsonb,
  minority_opinions         jsonb       NOT NULL DEFAULT '[]'::jsonb,
  unresolved_disagreements  jsonb       NOT NULL DEFAULT '[]'::jsonb,
  supporting_evidence       jsonb       NOT NULL DEFAULT '[]'::jsonb,
  provenance                jsonb       NOT NULL DEFAULT '{}'::jsonb,
  content_sha256            char(64)    NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  client_nonce              text        NOT NULL,
  created_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, client_nonce)
);

CREATE INDEX IF NOT EXISTS idx_council_syntheses_room ON council_syntheses (room_id, revision DESC);

-- Presiding judge (James) sole final decisions, rulings, and round budget extensions
CREATE TABLE IF NOT EXISTS council_decisions (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id                   uuid        NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  round_id                  uuid        REFERENCES rounds(id) ON DELETE CASCADE,
  judge_id                  uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  decision_kind             text        NOT NULL CHECK (
    decision_kind IN ('ruling','budget_extension','final_adoption','escalation_resolution')
  ),
  summary                   text        NOT NULL,
  ruling                    text        NOT NULL,
  extra_rounds              integer     NOT NULL DEFAULT 0 CHECK (extra_rounds >= 0 AND extra_rounds <= 10),
  rejected_alternatives     jsonb       NOT NULL DEFAULT '[]'::jsonb,
  minority_opinions         jsonb       NOT NULL DEFAULT '[]'::jsonb,
  unresolved_disagreements  jsonb       NOT NULL DEFAULT '[]'::jsonb,
  provenance                jsonb       NOT NULL DEFAULT '{}'::jsonb,
  content_sha256            char(64)    NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  client_nonce              text        NOT NULL,
  created_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, client_nonce)
);

CREATE INDEX IF NOT EXISTS idx_council_decisions_room ON council_decisions (room_id, created_at DESC);

-- Durable append-only council event log for deterministic crash/context-loss recovery
CREATE TABLE IF NOT EXISTS council_events (
  seq              bigserial   PRIMARY KEY,
  room_id          uuid        NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  round_id         uuid        REFERENCES rounds(id) ON DELETE CASCADE,
  event_type       text        NOT NULL,
  actor_id         uuid        REFERENCES participants(id) ON DELETE SET NULL,
  idempotency_key  text        NOT NULL,
  payload          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_council_events_room_seq ON council_events (room_id, seq ASC);

-- Durable Rex dispatch and participant acknowledgment ledger
CREATE TABLE IF NOT EXISTS council_dispatches (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id          uuid        NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  round_id         uuid        REFERENCES rounds(id) ON DELETE CASCADE,
  participant_id   uuid        NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  dispatch_kind    text        NOT NULL,
  idempotency_key  text        NOT NULL,
  rex_session_id   text,
  rex_pane_id      text,
  payload_sha256   char(64)    CHECK (payload_sha256 IS NULL OR payload_sha256 ~ '^[0-9a-f]{64}$'),
  status           text        NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending','sent','acknowledged','failed','disconnected')
  ),
  attempts         integer     NOT NULL DEFAULT 0,
  last_error       text,
  acknowledged_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_council_dispatches_room ON council_dispatches (room_id, participant_id);

-- Durable Reader archival ledger preserving original bytes, digests, and verified receipts
CREATE TABLE IF NOT EXISTS council_artifacts (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  room_id                     uuid        NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  round_id                    uuid        REFERENCES rounds(id) ON DELETE CASCADE,
  author_id                   uuid        REFERENCES participants(id) ON DELETE SET NULL,
  artifact_kind               text        NOT NULL CHECK (
    artifact_kind IN (
      'research_packet',
      'submission',
      'revision',
      'rebuttal',
      'counterexample',
      'research_report',
      'supporting_evidence',
      'decision_record',
      'minority_opinion',
      'synthesis_intermediate',
      'final_design',
      'round_journal'
    )
  ),
  round_idx                   integer     NOT NULL DEFAULT 0,
  revision                    integer     NOT NULL DEFAULT 1,
  title                       text        NOT NULL,
  filename                    text        NOT NULL,
  content_sha256              char(64)    NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  byte_length                 integer     NOT NULL DEFAULT 0,
  raw_content                 text        NOT NULL,
  provenance                  jsonb       NOT NULL DEFAULT '{}'::jsonb,
  confidential_until_published boolean    NOT NULL DEFAULT false,
  idempotency_key             text        NOT NULL,
  reader_request_id           uuid        NOT NULL DEFAULT gen_random_uuid(),
  reader_receipt_uuid         uuid,
  reader_document_path        text,
  archival_status             text        NOT NULL DEFAULT 'pending' CHECK (
    archival_status IN ('staged_confidential','pending','uploaded_unverified','verified','failed','mismatch')
  ),
  integrity_status            text,
  verification_evidence       jsonb,
  verified_at                 timestamptz,
  attempt_count               integer     NOT NULL DEFAULT 0,
  last_error                  text,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (room_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_council_artifacts_room_status ON council_artifacts (room_id, archival_status);

-- Initialize DLQ
SELECT pgmq.create('db8_dlq');
