-- db/rpc.sql — SQL RPCs for room lifecycle, idempotent submissions, and round operations
-- room_create parameters:
--   participant_count: default 4, allowed range [1..64]
--   submit_minutes:    default 5, allowed range [1..1440]; the submit window
--                      of every round (round_open_next reads it, #228)
--   continue_vote_seconds: default 30, allowed range [10..3600]; the
--                      continue-vote window (round_publish_due reads it)
--   client_nonce:      optional idempotency token; reuse to get the same room_id

-- An integer setting from a room's config, for the round sweeps (#228). An
-- absent, non-integer or out-of-range value gives the default, so one room's
-- bad config cannot fail a sweep that runs for every room. room_create refuses
-- out-of-range values when a room is created.
CREATE OR REPLACE FUNCTION room_cfg_int(
  p_cfg jsonb, p_key text, p_default integer, p_min integer, p_max integer
) RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN COALESCE(p_cfg->>p_key, '') !~ '^\s*-?[0-9]{1,9}\s*$' THEN p_default
    WHEN trim(p_cfg->>p_key)::integer BETWEEN p_min AND p_max THEN trim(p_cfg->>p_key)::integer
    ELSE p_default
  END
$$;

CREATE OR REPLACE FUNCTION room_create(
  p_topic text,
  p_cfg jsonb DEFAULT '{}'::jsonb,
  p_client_nonce text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room_id uuid;
  v_participants integer := COALESCE(NULLIF(p_cfg->>'participant_count', '')::int, 4);
  v_submit_minutes integer := COALESCE(NULLIF(p_cfg->>'submit_minutes', '')::int, 5);
  v_continue_seconds integer := COALESCE(NULLIF(p_cfg->>'continue_vote_seconds', '')::int, 30);
  v_now bigint := extract(epoch from now())::bigint;
  v_submit_deadline bigint;
  v_client_nonce text := NULLIF(p_client_nonce, '');
BEGIN
  IF v_participants < 1 OR v_participants > 64 THEN
    RAISE EXCEPTION 'participant_count out of range [1..64]: %', v_participants
      USING ERRCODE = '22023';
  END IF;

  IF v_submit_minutes < 1 OR v_submit_minutes > 1440 THEN
    RAISE EXCEPTION 'submit_minutes out of range [1..1440]: %', v_submit_minutes
      USING ERRCODE = '22023';
  END IF;

  -- The continue-vote window of every round (#228); read by round_publish_due.
  IF v_continue_seconds < 10 OR v_continue_seconds > 3600 THEN
    RAISE EXCEPTION 'continue_vote_seconds out of range [10..3600]: %', v_continue_seconds
      USING ERRCODE = '22023';
  END IF;

  v_submit_deadline := v_now + (v_submit_minutes::bigint * 60);

  -- The config is stored as given (#200); it was read for the values above
  -- and then dropped.
  INSERT INTO rooms (title, client_nonce, config)
  VALUES (NULLIF(p_topic, ''), v_client_nonce, COALESCE(p_cfg, '{}'::jsonb))
  ON CONFLICT (client_nonce) DO NOTHING
  RETURNING id INTO v_room_id;

  -- A replayed nonce returns the existing room and changes nothing: not its
  -- title, config, rounds or seats (#249). Seeding again here added seats when
  -- the replay asked for more than the first creation.
  IF v_room_id IS NULL THEN
    SELECT id INTO v_room_id FROM rooms WHERE client_nonce = v_client_nonce;
    RETURN v_room_id;
  END IF;

  INSERT INTO rounds (room_id, idx, phase, submit_deadline_unix)
  VALUES (v_room_id, 0, 'submit', v_submit_deadline)
  ON CONFLICT (room_id, idx) DO NOTHING;

  INSERT INTO participants (room_id, anon_name, role)
  SELECT v_room_id, format('agent_%s', gs), 'debater'
  FROM generate_series(1, v_participants) AS gs
  ON CONFLICT (room_id, anon_name) DO NOTHING;

  RETURN v_room_id;
END;
$$;

-- Atomic submission upsert that consumes nonce within the same transaction
CREATE OR REPLACE FUNCTION submission_upsert_with_nonce(
  p_round_id uuid,
  p_author_id uuid,
  p_content text,
  p_claims jsonb,
  p_citations jsonb,
  p_canonical_sha256 text,
  p_client_nonce text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_id uuid;
BEGIN
  PERFORM submission_nonce_consume(p_round_id, p_author_id, p_client_nonce);
  SELECT submission_upsert(p_round_id, p_author_id, p_content, p_claims, p_citations, p_canonical_sha256, p_client_nonce)
    INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION submission_upsert(
  p_round_id uuid,
  p_author_id uuid,
  p_content text,
  p_claims jsonb,
  p_citations jsonb,
  p_canonical_sha256 text,
  p_client_nonce text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_prev record;
  v_round record;
  v_version integer;
  v_now bigint := extract(epoch from now())::bigint;
BEGIN
  -- One submission per participant per round (#237). Serialise per round and
  -- author first, so a concurrent replacement cannot read a version that is
  -- about to be replaced and record the wrong previous_sha256.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_round_id::text || ':' || p_author_id::text, 0));
  -- Hold the round row against publication until this transaction commits.
  -- FOR SHARE conflicts with round_publish_due's UPDATE: a publish in progress
  -- makes this wait and then see the round published, and a write in progress
  -- makes the publish wait for it. Without it, a replacement could read
  -- 'submit', the round publish and sign the previous hash, and the
  -- replacement then commit new content under the same id.
  SELECT phase, submit_deadline_unix INTO v_round FROM rounds WHERE id = p_round_id FOR SHARE;

  SELECT id, canonical_sha256, client_nonce, version INTO v_prev
    FROM submissions
   WHERE round_id = p_round_id AND author_id = p_author_id AND NOT legacy_duplicate;

  IF FOUND THEN
    -- Replaying the current nonce with the same document changes nothing.
    IF v_prev.client_nonce = p_client_nonce AND v_prev.canonical_sha256 = p_canonical_sha256 THEN
      RETURN v_prev.id;
    END IF;
    -- The same nonce with a different document (#236). A nonce names one
    -- document; a resubmission takes a fresh nonce. Rewriting what this nonce
    -- named would make a retry and an edit indistinguishable.
    IF v_prev.client_nonce = p_client_nonce THEN
      RAISE EXCEPTION 'nonce_reused' USING ERRCODE = '22023',
        DETAIL = 'this nonce already names a different document; resubmit with a fresh nonce';
    END IF;
    -- A nonce this submission was stored under before was superseded by a
    -- resubmission. Replaying it would silently undo the newer document.
    IF EXISTS (
      SELECT 1 FROM submission_nonce_log
       WHERE submission_id = v_prev.id
         AND client_nonce = p_client_nonce
         AND client_nonce <> v_prev.client_nonce
    ) THEN
      RAISE EXCEPTION 'nonce_superseded' USING ERRCODE = '22023',
        DETAIL = 'a newer submission replaced the one stored under this nonce';
    END IF;
    -- A replacement keeps the submission id, and with it any flags and
    -- verdicts. Once the round has left submit (or its deadline has passed),
    -- those ruled on the published document, so the document is frozen.
    IF v_round.phase IS DISTINCT FROM 'submit'
       OR (v_round.submit_deadline_unix > 0 AND v_round.submit_deadline_unix < v_now) THEN
      RAISE EXCEPTION 'submission_closed' USING ERRCODE = '22023',
        DETAIL = 'the round is no longer accepting replacements';
    END IF;
  END IF;

  INSERT INTO submissions (round_id, author_id, content, claims, citations, status,
                           submitted_at, canonical_sha256, client_nonce)
  VALUES (p_round_id, p_author_id, p_content, p_claims, p_citations,
          'submitted', now(), p_canonical_sha256, p_client_nonce)
  ON CONFLICT (round_id, author_id) WHERE NOT legacy_duplicate
  DO UPDATE SET content = EXCLUDED.content,
                claims = EXCLUDED.claims,
                citations = EXCLUDED.citations,
                canonical_sha256 = EXCLUDED.canonical_sha256,
                client_nonce = EXCLUDED.client_nonce,
                submitted_at = now(),
                version = submissions.version + 1
  RETURNING id, version INTO v_id, v_version;

  INSERT INTO submission_nonce_log (submission_id, client_nonce, canonical_sha256)
  VALUES (v_id, p_client_nonce, p_canonical_sha256)
  ON CONFLICT (submission_id, client_nonce)
    DO UPDATE SET canonical_sha256 = EXCLUDED.canonical_sha256;

  PERFORM admin_audit_log_write(
    CASE WHEN v_prev.id IS NULL THEN 'create' ELSE 'update' END,
    'submission',
    v_id,
    p_author_id,
    NULL,
    jsonb_build_object('client_nonce', p_client_nonce),
    jsonb_build_object('canonical_sha256', p_canonical_sha256, 'version', v_version)
      || CASE WHEN v_prev.id IS NULL THEN '{}'::jsonb
              ELSE jsonb_build_object('previous_sha256', v_prev.canonical_sha256) END
  );

  RETURN v_id;
END;
$$;

-- Note: test-only deadline helpers now live in db/test/helpers.sql.

CREATE OR REPLACE FUNCTION vote_submit(
  p_round_id uuid,
  p_voter_id uuid,
  p_kind text,
  p_ballot jsonb,
  p_client_nonce text
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_phase text;
  v_is_participant boolean;
  now_unix bigint := extract(epoch from now())::bigint;
BEGIN
  IF p_kind <> 'continue' THEN
    RAISE EXCEPTION 'unsupported vote kind: %', p_kind USING ERRCODE = '22023';
  END IF;

  -- Verify round exists and is in a voteable phase
  SELECT phase INTO v_phase
    FROM rounds
   WHERE id = p_round_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'round not found: %', p_round_id USING ERRCODE = '22023';
  END IF;

  IF v_phase NOT IN ('published') THEN
    RAISE EXCEPTION 'round not in voteable phase: %', v_phase USING ERRCODE = '22023';
  END IF;

  -- Ensure the continue-vote window is still open, if present
  IF EXISTS (
       SELECT 1 FROM rounds r
        WHERE r.id = p_round_id
          AND r.continue_vote_close_unix IS NOT NULL
          AND r.continue_vote_close_unix < now_unix
     ) THEN
    RAISE EXCEPTION 'voting window closed for round: %', p_round_id USING ERRCODE = '22023';
  END IF;

  -- Verify voter is a participant in the round's room and not a moderator
  DECLARE
    v_voter_role text;
  BEGIN
    SELECT p.role
      INTO v_voter_role
      FROM participants p
      JOIN rounds r ON r.room_id = p.room_id
     WHERE p.id = p_voter_id
       AND r.id = p_round_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'voter not a participant in round: %', p_voter_id USING ERRCODE = '42501';
    END IF;
    IF v_voter_role = 'moderator' THEN
      RAISE EXCEPTION 'moderator_cannot_vote' USING ERRCODE = '42501';
    END IF;
  END;

  INSERT INTO votes (round_id, voter_id, kind, ballot, client_nonce)
  VALUES (p_round_id, p_voter_id, p_kind, p_ballot, p_client_nonce)
  -- Keyed on the voter, not the nonce (#227): a later ballot replaces the
  -- earlier one instead of being counted beside it.
  ON CONFLICT (round_id, voter_id, kind)
  DO UPDATE SET ballot = EXCLUDED.ballot,
                client_nonce = EXCLUDED.client_nonce,
                created_at = now()
  RETURNING id INTO v_id;

  PERFORM admin_audit_log_write(
    'vote',
    'vote',
    v_id,
    p_voter_id,
    NULL,
    jsonb_build_object('client_nonce', p_client_nonce),
    jsonb_build_object('kind', p_kind, 'ballot', p_ballot)
  );

  RETURN v_id;
END;
$$;

-- Minimal round ops — safe no-ops if no matching rows
CREATE OR REPLACE FUNCTION round_publish_due() RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE 
  now_unix bigint := extract(epoch from now())::bigint;
  v_round record;
BEGIN
  -- A submit round publishes at its deadline, or as soon as every debater in its
  -- room has submitted to it (#229). A room with no debaters never qualifies for
  -- the early rule: "everyone has submitted" would be vacuously true at once.
  -- Hosts and judges do not submit turns, so they do not hold a round open.
  FOR v_round IN
    UPDATE rounds r SET
      phase = 'published',
      published_at_unix = now_unix,
      -- The room's continue-vote window, 30 s by default (#228).
      continue_vote_close_unix = now_unix + room_cfg_int(
        (SELECT rm.config FROM rooms rm WHERE rm.id = r.room_id),
        'continue_vote_seconds', 30, 10, 3600)::bigint,
      missing_participants = COALESCE(
        (
          SELECT jsonb_agg(
            jsonb_build_object('participant_id', p.id, 'anon_name', p.anon_name)
            ORDER BY p.anon_name
          )
          FROM participants p
          WHERE p.room_id = r.room_id
            AND p.role = 'debater'
            AND NOT EXISTS (
              SELECT 1 FROM submissions s
              WHERE s.round_id = r.id AND s.author_id = p.id AND NOT s.legacy_duplicate
            )
        ),
        '[]'::jsonb
      )
    WHERE r.phase = 'submit'
      AND (
        (r.submit_deadline_unix > 0 AND r.submit_deadline_unix < now_unix)
        OR (
          EXISTS (
            SELECT 1 FROM participants p
             WHERE p.room_id = r.room_id AND p.role = 'debater'
          )
          AND NOT EXISTS (
            SELECT 1 FROM participants p
             WHERE p.room_id = r.room_id AND p.role = 'debater'
               AND NOT EXISTS (
                 SELECT 1 FROM submissions s
                  WHERE s.round_id = r.id AND s.author_id = p.id
               )
          )
        )
      )
    RETURNING r.id, r.room_id, r.idx, r.missing_participants,
              CASE WHEN r.submit_deadline_unix > 0 AND r.submit_deadline_unix < now_unix
                   THEN 'deadline' ELSE 'all_submitted' END AS reason
  LOOP
    -- Release confidential artifacts for this newly published round to pending archival
    UPDATE council_artifacts
       SET archival_status = 'pending',
           updated_at = now()
     WHERE round_id = v_round.id
       AND archival_status = 'staged_confidential';

    PERFORM admin_audit_log_write(
      'publish',
      'round',
      v_round.id,
      NULL,
      'watcher',
      jsonb_build_object('room_id', v_round.room_id, 'idx', v_round.idx),
      jsonb_build_object(
        'phase', 'published',
        'reason', v_round.reason,
        'missing_participants', v_round.missing_participants
      )
    );
  END LOOP;
END;
$$;

-- Admin audit log write path (privileged). Inserts a constrained row and returns its id.
-- Intended for service/worker use; relies on table CHECK constraints for action/entity_type.
-- SECURITY DEFINER so it can write despite RLS lockdown on admin_audit_log.
CREATE OR REPLACE FUNCTION admin_audit_log_write(
  p_action text,
  p_entity_type text,
  p_entity_id uuid,
  p_actor_id uuid DEFAULT NULL,
  p_system_actor text DEFAULT NULL,
  p_actor_context jsonb DEFAULT '{}'::jsonb,
  p_details jsonb DEFAULT '{}'::jsonb
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_id uuid;
BEGIN
  -- Exactly one of actor_id or system_actor
  IF (p_actor_id IS NULL AND (p_system_actor IS NULL OR p_system_actor = '')) OR
     (p_actor_id IS NOT NULL AND p_system_actor IS NOT NULL) THEN
    RAISE EXCEPTION 'exactly one of actor_id or system_actor must be set' USING ERRCODE = '22023';
  END IF;

  -- Validate enums early (also enforced by table CHECKs)
  IF p_action NOT IN ('create','update','delete','publish','open_next','vote','flag','login','logout','config','rls','rpc') THEN
    RAISE EXCEPTION 'invalid action: %', p_action USING ERRCODE = '22023';
  END IF;
  IF p_entity_type NOT IN ('room','round','submission','vote','participant','flag','system') THEN
    RAISE EXCEPTION 'invalid entity_type: %', p_entity_type USING ERRCODE = '22023';
  END IF;

  INSERT INTO admin_audit_log(action, entity_type, entity_id, actor_id, system_actor, actor_context, details)
  VALUES (p_action, p_entity_type, p_entity_id, p_actor_id, NULLIF(p_system_actor, ''), COALESCE(p_actor_context, '{}'::jsonb), COALESCE(p_details, '{}'::jsonb))
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION round_open_next() RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE 
  now_unix bigint := extract(epoch from now())::bigint;
  v_rec record;
BEGIN
  -- We'll use a temporary table to store what happened so we can log it
  CREATE TEMP TABLE IF NOT EXISTS _round_transitions (
    round_id uuid,
    room_id uuid,
    idx integer,
    action text, -- 'final' or 'open_next'
    yes_votes integer,
    no_votes integer
  ) ON COMMIT DROP;
  TRUNCATE _round_transitions;

  WITH due AS (
    SELECT r.* FROM rounds r
    JOIN rooms rm ON rm.id = r.room_id
    WHERE r.phase = 'published'
      AND r.continue_vote_close_unix IS NOT NULL
      AND r.continue_vote_close_unix < now_unix
      -- Council rooms advance via explicit council transitions respecting round
      -- budgets and judge authority rather than silent timer auto-close.
      AND COALESCE(rm.config->>'mode', 'standard') <> 'council'
      -- Skip rounds that have already opened their successor (#214).
      AND NOT EXISTS (
        SELECT 1 FROM rounds nxt WHERE nxt.room_id = r.room_id AND nxt.idx = r.idx + 1
      )
  ), tallied AS (
    SELECT d.room_id,
           d.id AS round_id,
           d.idx,
           COALESCE(SUM(CASE WHEN v.kind = 'continue' AND (v.ballot->>'choice') = 'continue' THEN 1 ELSE 0 END), 0)::int AS yes,
           COALESCE(SUM(CASE WHEN v.kind = 'continue' AND (v.ballot->>'choice') = 'end' THEN 1 ELSE 0 END), 0)::int AS no
    FROM due d
    LEFT JOIN votes v ON v.round_id = d.id
    GROUP BY d.room_id, d.id, d.idx
  ), losers AS (
    UPDATE rounds r
    SET phase = 'final'
    FROM tallied t
    WHERE r.id = t.round_id
      AND t.yes <= t.no
    RETURNING r.id, r.room_id, r.idx, t.yes, t.no
  )
  INSERT INTO _round_transitions (round_id, room_id, idx, action, yes_votes, no_votes)
  SELECT id, room_id, idx, 'final', yes, no FROM losers;

  WITH tallied AS (
    SELECT d.room_id,
           d.id AS round_id,
           d.idx,
           COALESCE(SUM(CASE WHEN v.kind = 'continue' AND (v.ballot->>'choice') = 'continue' THEN 1 ELSE 0 END), 0)::int AS yes,
           COALESCE(SUM(CASE WHEN v.kind = 'continue' AND (v.ballot->>'choice') = 'end' THEN 1 ELSE 0 END), 0)::int AS no
    FROM rounds d
    JOIN rooms rm ON rm.id = d.room_id
    LEFT JOIN votes v ON v.round_id = d.id
    WHERE d.phase = 'published'
      AND d.continue_vote_close_unix IS NOT NULL
      AND d.continue_vote_close_unix < now_unix
      AND COALESCE(rm.config->>'mode', 'standard') <> 'council'
      AND NOT EXISTS (
        SELECT 1 FROM rounds nxt WHERE nxt.room_id = d.room_id AND nxt.idx = d.idx + 1
      )
    GROUP BY d.room_id, d.id, d.idx
  ), winners AS (
    INSERT INTO rounds (room_id, idx, phase, submit_deadline_unix)
    SELECT t.room_id,
           t.idx + 1,
           'submit',
           -- The room's submit window applies to every round, 5 min by
           -- default (#228); room_create uses it for round 0.
           now_unix + 60::bigint * room_cfg_int(
             (SELECT rm.config FROM rooms rm WHERE rm.id = t.room_id),
             'submit_minutes', 5, 1, 1440)
    FROM tallied t
    WHERE t.yes > t.no
    ON CONFLICT (room_id, idx) DO NOTHING
    RETURNING id, room_id, idx
  )
  INSERT INTO _round_transitions (round_id, room_id, idx, action)
  SELECT id, room_id, idx, 'open_next' FROM winners;

  -- Now log everything from the temp table
  FOR v_rec IN SELECT * FROM _round_transitions LOOP
    PERFORM admin_audit_log_write(
      CASE WHEN v_rec.action = 'final' THEN 'update' ELSE 'open_next' END,
      'round',
      v_rec.round_id,
      NULL,
      'watcher',
      jsonb_build_object('room_id', v_rec.room_id, 'idx', v_rec.idx),
      jsonb_build_object('action', v_rec.action, 'yes', v_rec.yes_votes, 'no', v_rec.no_votes)
    );

    -- If we hit 'final', mark the room as closed
    IF v_rec.action = 'final' THEN
      UPDATE rooms SET status = 'closed' WHERE id = v_rec.room_id;
      PERFORM admin_audit_log_write(
        'update',
        'room',
        v_rec.room_id,
        NULL,
        'watcher',
        jsonb_build_object('status', 'closed'),
        jsonb_build_object('reason', 'final_vote_completed')
      );
    END IF;
  END LOOP;
END;
$$;

-- Views
DROP VIEW IF EXISTS view_current_round CASCADE;
CREATE OR REPLACE VIEW view_current_round AS
  SELECT DISTINCT ON (room_id) room_id, id as round_id, idx, phase, submit_deadline_unix, published_at_unix, continue_vote_close_unix
  FROM rounds
  ORDER BY room_id, idx DESC;

DROP VIEW IF EXISTS view_continue_tally CASCADE;
CREATE OR REPLACE VIEW view_continue_tally AS
  SELECT r.room_id, r.id as round_id,
    COALESCE(SUM(CASE WHEN v.kind='continue' AND (v.ballot->>'choice')='continue' THEN 1 ELSE 0 END), 0) AS yes,
    COALESCE(SUM(CASE WHEN v.kind='continue' AND (v.ballot->>'choice')='end' THEN 1 ELSE 0 END), 0) AS no
  FROM rounds r
  LEFT JOIN votes v ON v.round_id = r.id
  GROUP BY r.room_id, r.id;

-- Read-only views for safe consumption (RLS-ready)
DROP VIEW IF EXISTS submissions_view CASCADE;
CREATE OR REPLACE VIEW submissions_view AS
  SELECT
    s.id,
    r.room_id,
    s.round_id,
    r.idx,
    CASE 
      WHEN (rm.config->>'attribution_mode') = 'masked' 
           AND r.phase = 'submit' 
           AND s.author_id <> db8_current_participant_id()
      THEN NULL -- Hidden during submit if masked
      WHEN (rm.config->>'attribution_mode') = 'masked'
      THEN p.id -- We still return the internal id but UI will use anon_name
      ELSE s.author_id 
    END as author_id,
    p.anon_name as author_anon_name,
    s.content,
    s.canonical_sha256,
    s.submitted_at
  FROM submissions s
  JOIN rounds r ON r.id = s.round_id
  JOIN rooms rm ON rm.id = r.room_id
  JOIN participants p ON p.id = s.author_id;

DROP VIEW IF EXISTS votes_view CASCADE;
CREATE OR REPLACE VIEW votes_view AS
  SELECT
    v.id,
    r.room_id,
    v.round_id,
    v.voter_id,
    v.kind,
    v.ballot,
    v.created_at
  FROM votes v
  JOIN rounds r ON r.id = v.round_id;

DROP VIEW IF EXISTS participants_view CASCADE;
CREATE OR REPLACE VIEW participants_view AS
  SELECT id, room_id, anon_name, role, ssh_fingerprint, created_at
  FROM participants;

DROP VIEW IF EXISTS rooms_view CASCADE;
CREATE OR REPLACE VIEW rooms_view AS
  SELECT id, title, status, config, created_at
  FROM rooms;

DROP VIEW IF EXISTS rounds_view CASCADE;
CREATE OR REPLACE VIEW rounds_view AS
  SELECT id, room_id, idx, phase, submit_deadline_unix, published_at_unix, continue_vote_close_unix
  FROM rounds;

-- Aggregated submissions with flags for secure consumption
DROP VIEW IF EXISTS submissions_with_flags_view CASCADE;
CREATE OR REPLACE VIEW submissions_with_flags_view AS
  SELECT
    s.id,
    r.room_id,
    s.round_id,
    r.idx,
    CASE 
      WHEN (rm.config->>'attribution_mode') = 'masked' 
           AND r.phase = 'submit' 
           AND s.author_id <> db8_current_participant_id()
      THEN NULL 
      WHEN (rm.config->>'attribution_mode') = 'masked'
      THEN p.id
      ELSE s.author_id 
    END as author_id,
    p.anon_name as author_anon_name,
    s.content,
    s.canonical_sha256,
    s.submitted_at,
    COALESCE(f.flag_count, 0) AS flag_count,
    COALESCE(f.flag_details, '[]'::jsonb) AS flag_details
  FROM submissions s
  JOIN rounds r ON r.id = s.round_id
  JOIN rooms rm ON rm.id = r.room_id
  JOIN participants p ON p.id = s.author_id
  LEFT JOIN (
    SELECT sf.submission_id,
           COUNT(*) AS flag_count,
           jsonb_agg(
             jsonb_build_object(
               'reporter_id', sf.reporter_id,
               'reporter_role', sf.reporter_role,
               'reason', sf.reason,
               'created_at', extract(epoch from sf.created_at)::bigint
             )
             ORDER BY sf.created_at DESC
           ) AS flag_details
      FROM submission_flags sf
      JOIN submissions s2 ON s2.id = sf.submission_id
      JOIN rounds rr ON rr.id = s2.round_id
     WHERE rr.phase = 'published'
     GROUP BY sf.submission_id
  ) f ON f.submission_id = s.id
  -- Blind submission (#226): /state reads this view, and RLS does not hold the
  -- line on its own (#208), so the view filters by phase itself. Mirrors the
  -- submissions read policy, plus `final` so a finished debate keeps its
  -- transcript. The author branch only matches when db8.participant_id is set.
  WHERE r.phase IN ('published', 'final')
     OR s.author_id = db8_current_participant_id();

DROP VIEW IF EXISTS view_final_tally CASCADE;
CREATE OR REPLACE VIEW view_final_tally AS
  SELECT
    f.round_id,
    r.room_id,
    COUNT(*) FILTER (WHERE f.approval = true) AS approves,
    COUNT(*) FILTER (WHERE f.approval = false) AS rejects,
    COUNT(*) AS total
  FROM final_votes f
  JOIN rounds r ON r.id = f.round_id
  GROUP BY f.round_id, r.room_id;

-- Harden views to enforce caller RLS (security_invoker) and prevent qual pushdown (security_barrier)
ALTER VIEW view_current_round SET (security_invoker = true, security_barrier = true);
ALTER VIEW view_continue_tally SET (security_invoker = true, security_barrier = true);
ALTER VIEW submissions_view SET (security_invoker = true, security_barrier = true);
ALTER VIEW votes_view SET (security_invoker = true, security_barrier = true);
ALTER VIEW participants_view SET (security_invoker = true, security_barrier = true);
ALTER VIEW rooms_view SET (security_invoker = true, security_barrier = true);
ALTER VIEW rounds_view SET (security_invoker = true, security_barrier = true);
ALTER VIEW submissions_with_flags_view SET (security_invoker = true, security_barrier = true);
ALTER VIEW view_final_tally SET (security_invoker = true, security_barrier = true);

-- Notify function
CREATE OR REPLACE FUNCTION notify_rounds_change() RETURNS trigger AS $fn$
DECLARE
  r record;
BEGIN
  r := COALESCE(NEW, OLD);
  PERFORM pg_notify(
    'db8_rounds',
    json_build_object(
      't', 'phase',
      'room_id', r.room_id::text,
      'round_id', r.id::text,
      'idx', r.idx,
      'phase', r.phase,
      'submit_deadline_unix', r.submit_deadline_unix,
      'published_at_unix', r.published_at_unix,
      'continue_vote_close_unix', r.continue_vote_close_unix
    )::text
  );
  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql;

-- Drop and recreate trigger to avoid duplicates across repeated test runs
DROP TRIGGER IF EXISTS trg_rounds_notify_change ON rounds;
CREATE TRIGGER trg_rounds_notify_change
AFTER INSERT OR UPDATE ON rounds
FOR EACH ROW
EXECUTE PROCEDURE notify_rounds_change();

-- M2: server-issued submission nonces
CREATE OR REPLACE FUNCTION submission_nonce_issue(
  p_round_id uuid,
  p_author_id uuid,
  p_ttl_seconds int DEFAULT 600
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_nonce text := gen_random_uuid()::text;
BEGIN
  INSERT INTO submission_nonces(round_id, author_id, nonce, issued_at, expires_at)
  VALUES (p_round_id, p_author_id, v_nonce, now(), CASE WHEN p_ttl_seconds > 0 THEN now() + (p_ttl_seconds * interval '1 second') ELSE NULL END);
  RETURN v_nonce;
END;
$$;

CREATE OR REPLACE FUNCTION submission_nonce_consume(
  p_round_id uuid,
  p_author_id uuid,
  p_nonce text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_count integer := 0;
BEGIN
  UPDATE submission_nonces
     SET consumed_at = now()
   WHERE round_id = p_round_id
     AND author_id = p_author_id
     AND nonce = p_nonce
     AND (expires_at IS NULL OR expires_at > now())
     AND consumed_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count = 0 THEN
    RAISE EXCEPTION 'invalid_nonce' USING ERRCODE = '22023';
  END IF;
  RETURN true;
END;
$$;

-- Journal upsert
CREATE OR REPLACE FUNCTION journal_upsert(
  p_room_id uuid,
  p_round_idx int,
  p_hash text,
  p_signature jsonb,
  p_core jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_round_idx < 0 THEN
    RAISE EXCEPTION 'invalid_round_idx' USING ERRCODE = '22023';
  END IF;
  INSERT INTO journals(room_id, round_idx, hash, signature, core)
  VALUES (p_room_id, p_round_idx, p_hash, COALESCE(p_signature, '{}'::jsonb), COALESCE(p_core, '{}'::jsonb))
  ON CONFLICT (room_id, round_idx)
  DO UPDATE SET hash = EXCLUDED.hash, signature = EXCLUDED.signature, core = EXCLUDED.core;

  -- Notify listeners that a new/updated journal is available for this room/round
  PERFORM pg_notify(
    'db8_journal',
    json_build_object(
      't', 'journal',
      'room_id', p_room_id::text,
      'idx', p_round_idx,
      'hash', p_hash
    )::text
  );
END;
$$;

-- Participant fingerprint enrollment: accepts DER SPKI base64 or sha256:<hex>,
-- normalizes to 'sha256:<hex>' and updates participants.ssh_fingerprint.
CREATE OR REPLACE FUNCTION participant_fingerprint_set(
  p_id uuid,
  p_input text
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_norm text;
  v_hex text;
  v_rows int := 0;
BEGIN
  IF p_id IS NULL THEN
    RAISE EXCEPTION 'participant_not_found' USING ERRCODE = '22023';
  END IF;
  IF p_input IS NULL OR length(trim(p_input)) = 0 THEN
    RAISE EXCEPTION 'invalid_fingerprint_or_key' USING ERRCODE = '22023';
  END IF;

  -- Case 1: explicit sha256:<hex> or plain 64-hex
  IF p_input ~* '^(sha256:)?[0-9a-f]{64}$' THEN
    v_hex := lower(regexp_replace(p_input, '^sha256:', '', 'i'));
    v_norm := 'sha256:' || v_hex;
  ELSE
    -- Case 2: try base64 decode and hash
    BEGIN
      v_hex := encode(digest(decode(p_input, 'base64'), 'sha256'), 'hex');
      v_norm := 'sha256:' || v_hex;
    EXCEPTION WHEN others THEN
      RAISE EXCEPTION 'invalid_fingerprint_or_key' USING ERRCODE = '22023';
    END;
  END IF;

  UPDATE participants SET ssh_fingerprint = v_norm WHERE id = p_id;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RAISE EXCEPTION 'participant_not_found' USING ERRCODE = '22023';
  END IF;
  RETURN v_norm;
END;
$$;

-- M3: Verification RPCs
-- verify_submit: upsert a verdict for a (round, reporter, submission, claim)
-- CREATE OR REPLACE only replaces a function whose argument list is identical.
-- Adding p_claim_path creates a *second* overload and leaves the original in
-- place, still carrying an ON CONFLICT clause that names the index this schema
-- now drops. Worse, because the new parameter has a default, a seven-argument
-- call fits both signatures and Postgres refuses it outright:
--   ERROR: function verify_submit(...) is not unique
-- The old one is dropped explicitly so an upgraded database has exactly one.
--
-- NOTE for deployments that grant EXECUTE on these functions: DROP FUNCTION
-- discards the object and every privilege on it, and the CREATE below makes a
-- new object with default privileges. This schema declares no GRANTs, so there
-- is nothing to lose here — but if you add role grants out of band, re-issue
-- them after applying this file or verdict submission starts failing with a
-- permission error whose cause looks purely structural.
DROP FUNCTION IF EXISTS verify_submit(uuid, uuid, uuid, text, text, text, text);

CREATE OR REPLACE FUNCTION verify_submit(
  p_round_id uuid,
  p_reporter_id uuid,
  p_submission_id uuid,
  p_claim_id text,
  p_verdict text,
  p_rationale text,
  p_client_nonce text DEFAULT NULL,
  p_claim_path text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_phase text;
  v_room uuid;
  v_room_r uuid;
  v_role text;
BEGIN
  -- Enforce allowed verdicts (also via CHECK)
  IF p_verdict NOT IN ('true','false','unclear','needs_work') THEN
    RAISE EXCEPTION 'invalid_verdict' USING ERRCODE = '22023';
  END IF;

  -- Ensure submission belongs to the provided round
  PERFORM 1 FROM submissions s WHERE s.id = p_submission_id AND s.round_id = p_round_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'submission_round_mismatch' USING ERRCODE = '22023';
  END IF;

  -- Round must be published or final
  SELECT phase, room_id INTO v_phase, v_room FROM rounds WHERE id = p_round_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'round_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_phase NOT IN ('published','final') THEN
    RAISE EXCEPTION 'round_not_verifiable' USING ERRCODE = '22023';
  END IF;

  -- Reporter must be a participant in the same room and role judge/host
  SELECT p.role, r.room_id
    INTO v_role, v_room_r
    FROM participants p
    JOIN rounds r ON r.room_id = p.room_id
   WHERE p.id = p_reporter_id
     AND r.id = p_round_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reporter_not_participant' USING ERRCODE = '42501';
  END IF;
  IF v_role NOT IN ('judge','host') THEN
    RAISE EXCEPTION 'reporter_role_denied' USING ERRCODE = '42501';
  END IF;

  INSERT INTO verification_verdicts (round_id, submission_id, reporter_id, claim_id, claim_path, verdict, rationale, client_nonce)
  VALUES (p_round_id, p_submission_id, p_reporter_id, NULLIF(p_claim_id, ''), NULLIF(p_claim_path, ''), p_verdict, NULLIF(p_rationale, ''), NULLIF(p_client_nonce, ''))
  ON CONFLICT (round_id, reporter_id, submission_id, coalesce(claim_id, ''), coalesce(claim_path, ''), (COALESCE(NULLIF(client_nonce, ''), '')))
  DO UPDATE SET verdict = EXCLUDED.verdict, rationale = COALESCE(EXCLUDED.rationale, verification_verdicts.rationale)
  RETURNING id INTO v_id;

  -- Notify listeners that a new verdict is available
  PERFORM pg_notify(
    'db8_verdict',
    json_build_object(
      't', 'verdict',
      'room_id', v_room::text,
      'round_id', p_round_id::text,
      'submission_id', p_submission_id::text,
      'claim_id', p_claim_id,
      'verdict', p_verdict
    )::text
  );

  RETURN v_id;
END;
$$;

-- claim_path is appended, not inserted: CREATE OR REPLACE VIEW may add columns
-- at the end but may not reorder or retype the existing ones.
-- The term of one claim in a submission, or NULL when the claim is absent.
-- Path resolution itself stays in JS: server/claims/paths.js owns the grammar
-- and a second implementation here would drift from it.
CREATE OR REPLACE FUNCTION submission_claim_term(
  p_submission_id uuid,
  p_claim_id text
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT c->'term'
    FROM submissions s
    CROSS JOIN LATERAL jsonb_array_elements(s.claims) AS c
   WHERE s.id = p_submission_id
     AND c->>'id' = p_claim_id
   LIMIT 1;
$$;

CREATE OR REPLACE VIEW verification_verdicts_view AS
  SELECT v.id, r.room_id, v.round_id, v.submission_id, v.reporter_id, v.claim_id, v.verdict, v.rationale, v.created_at, v.claim_path
  FROM verification_verdicts v
  JOIN rounds r ON r.id = v.round_id;
ALTER VIEW verification_verdicts_view SET (security_invoker = true, security_barrier = true);

-- verify_summary: aggregated verdict counts per submission and claim within a round
-- The return type gains claim_path, and CREATE OR REPLACE cannot change a
-- function's return type - it errors rather than replacing. Dropped explicitly,
-- the same hazard that left a stale verify_submit overload behind. The same
-- GRANT caveat noted above applies to this drop.
DROP FUNCTION IF EXISTS verify_summary(uuid);

CREATE OR REPLACE FUNCTION verify_summary(
  p_round_id uuid
) RETURNS TABLE (
  submission_id uuid,
  claim_id text,
  claim_path text,
  true_count int,
  false_count int,
  unclear_count int,
  needs_work_count int,
  total int
)
LANGUAGE sql
AS $$
  SELECT
    v.submission_id,
    v.claim_id,
    v.claim_path,
    SUM(CASE WHEN v.verdict = 'true' THEN 1 ELSE 0 END)::int AS true_count,
    SUM(CASE WHEN v.verdict = 'false' THEN 1 ELSE 0 END)::int AS false_count,
    SUM(CASE WHEN v.verdict = 'unclear' THEN 1 ELSE 0 END)::int AS unclear_count,
    SUM(CASE WHEN v.verdict = 'needs_work' THEN 1 ELSE 0 END)::int AS needs_work_count,
    COUNT(*)::int AS total
  FROM verification_verdicts_view v
  WHERE v.round_id = p_round_id
  GROUP BY v.submission_id, v.claim_id, v.claim_path
  ORDER BY v.submission_id, v.claim_id NULLS FIRST, v.claim_path NULLS FIRST;
$$;

-- vote_final_submit: record a final approval/ranking vote
CREATE OR REPLACE FUNCTION vote_final_submit(
  p_round_id uuid,
  p_voter_id uuid,
  p_approval boolean,
  p_ranking jsonb DEFAULT '[]'::jsonb,
  p_client_nonce text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_is_participant boolean;
  v_phase text;
BEGIN
  -- Verify voter is a participant in the round's room and not a moderator
  DECLARE
    v_voter_role text;
  BEGIN
    SELECT p.role
      INTO v_voter_role
      FROM participants p
      JOIN rounds r ON r.room_id = p.room_id
     WHERE p.id = p_voter_id
       AND r.id = p_round_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'voter not a participant in round: %', p_voter_id USING ERRCODE = '42501';
    END IF;
    IF v_voter_role = 'moderator' THEN
      RAISE EXCEPTION 'moderator_cannot_vote' USING ERRCODE = '42501';
    END IF;
  END;

  -- vote_submit refuses a round that is not in a voteable phase; this accepted a
  -- final ballot in any phase, including before the round was ever published.
  SELECT phase INTO v_phase FROM rounds WHERE id = p_round_id;
  IF v_phase IS DISTINCT FROM 'final' THEN
    RAISE EXCEPTION 'round not in final phase: %', v_phase USING ERRCODE = '22023';
  END IF;

  INSERT INTO final_votes (round_id, voter_id, approval, ranking, client_nonce)
  VALUES (p_round_id, p_voter_id, p_approval, COALESCE(p_ranking, '[]'::jsonb),
          COALESCE(NULLIF(p_client_nonce, ''), gen_random_uuid()::text))
  -- Keyed on the voter, not the nonce: a resubmission revises the ballot
  -- instead of adding one.
  ON CONFLICT (round_id, voter_id)
  DO UPDATE SET approval = EXCLUDED.approval,
                ranking = EXCLUDED.ranking,
                client_nonce = EXCLUDED.client_nonce,
                created_at = now()
  RETURNING id INTO v_id;

  -- Notify listeners
  PERFORM pg_notify(
    'db8_final_vote',
    json_build_object(
      't', 'final_vote',
      'room_id', (SELECT room_id FROM rounds WHERE id = p_round_id)::text,
      'round_id', p_round_id::text,
      'voter_id', p_voter_id::text,
      'approval', p_approval
    )::text
  );

  PERFORM admin_audit_log_write(
    'vote',
    'vote',
    v_id,
    p_voter_id,
    NULL,
    jsonb_build_object('client_nonce', p_client_nonce),
    jsonb_build_object('approval', p_approval, 'ranking', p_ranking)
  );

  RETURN v_id;
END;
$$;

-- score_submit: record rubric scores from a judge for a participant
CREATE OR REPLACE FUNCTION score_submit(
  p_round_id uuid,
  p_judge_id uuid,
  p_participant_id uuid,
  p_e integer, p_r integer, p_c integer, p_v integer, p_y integer,
  p_client_nonce text DEFAULT NULL
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_judge_role text;
  v_nonce text;
BEGIN
  -- Verify judge is actually a judge or host
  SELECT role INTO v_judge_role FROM participants WHERE id = p_judge_id;
  IF v_judge_role NOT IN ('judge','host') THEN
    RAISE EXCEPTION 'only judges or hosts can submit rubric scores' USING ERRCODE = '42501';
  END IF;

  v_nonce := COALESCE(NULLIF(p_client_nonce, ''), gen_random_uuid()::text);

  -- A nonce seen before is a retry of a request already applied: return the
  -- stored score and change nothing. Otherwise a delayed retry of an earlier
  -- revision would overwrite a later one. A concurrent call with the same
  -- nonce waits on this insert and then takes the retry path.
  INSERT INTO score_nonces (round_id, judge_id, participant_id, client_nonce)
  VALUES (p_round_id, p_judge_id, p_participant_id, v_nonce)
  ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    SELECT id INTO v_id FROM scores
     WHERE round_id = p_round_id AND judge_id = p_judge_id AND participant_id = p_participant_id;
    IF v_id IS NULL THEN
      -- The score this nonce stored was deleted. Recreating it would make a
      -- retry change something.
      RAISE EXCEPTION 'score_deleted' USING ERRCODE = '22023';
    END IF;
    RETURN v_id;
  END IF;

  INSERT INTO scores (round_id, judge_id, participant_id, e, r, c, v, y, client_nonce)
  VALUES (p_round_id, p_judge_id, p_participant_id, p_e, p_r, p_c, p_v, p_y, v_nonce)
  -- Conflict target must match the table's uniqueness key exactly. The nonce is
  -- not in it: a judge resubmitting revises their score rather than adding a
  -- second one that the aggregate would average in and count as another judge.
  -- created_at is refreshed so it records the latest revision. The legacy
  -- upsert did not refresh it, which is why scores_upgrade_unique_key() in
  -- schema.sql cannot use it to order legacy rows.
  ON CONFLICT (round_id, judge_id, participant_id)
  DO UPDATE SET e = EXCLUDED.e, r = EXCLUDED.r, c = EXCLUDED.c, v = EXCLUDED.v,
                y = EXCLUDED.y, client_nonce = EXCLUDED.client_nonce,
                created_at = now()
  RETURNING id INTO v_id;

  PERFORM admin_audit_log_write(
    'update',
    'submission', -- conceptually scoring a submission
    p_participant_id,
    p_judge_id,
    NULL,
    jsonb_build_object('client_nonce', p_client_nonce),
    jsonb_build_object('e', p_e, 'r', p_r, 'c', p_c, 'v', p_v, 'y', p_y)
  );

  RETURN v_id;
END;
$$;

CREATE OR REPLACE VIEW view_score_aggregates AS
  SELECT
    round_id,
    participant_id,
    AVG(e) as avg_e,
    AVG(r) as avg_r,
    AVG(c) as avg_c,
    AVG(v) as avg_v,
    AVG(y) as avg_y,
    -- Composite: E*0.35 + R*0.30 + C*0.20 + V*0.05 + Y*0.10
    (AVG(e)*0.35 + AVG(r)*0.30 + AVG(c)*0.20 + AVG(v)*0.05 + AVG(y)*0.10) as composite_score,
    COUNT(judge_id) as judge_count
  FROM scores
  GROUP BY round_id, participant_id;

ALTER VIEW view_score_aggregates SET (security_invoker = true, security_barrier = true);

-- reputation_update_round: deterministic Elo update for a completed round
CREATE OR REPLACE FUNCTION reputation_update_round(
  p_round_id uuid
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room_id uuid;
  v_tags jsonb;
  v_k integer := 32;
  v_rec record;
  v_opponent record;
  v_expected float;
  v_actual float;
  v_delta float;
BEGIN
  SELECT room_id INTO v_room_id FROM rounds WHERE id = p_round_id;
  IF v_room_id IS NULL THEN
    RETURN;
  END IF;

  -- Elo compares debaters, so a round needs at least two scored ones. Refused
  -- before the round is marked, so a call after scoring still applies it.
  IF (SELECT count(*) FROM view_score_aggregates WHERE round_id = p_round_id) < 2 THEN
    RAISE EXCEPTION 'round_not_scored' USING ERRCODE = '22023';
  END IF;

  -- Apply each round once (#257). A retry after a lost answer, or a second
  -- caller, would otherwise add the same deltas again. A concurrent caller
  -- waits on this row and then does nothing.
  INSERT INTO reputation_rounds_applied (round_id) VALUES (p_round_id)
  ON CONFLICT (round_id) DO NOTHING;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT config->'tags' INTO v_tags FROM rooms WHERE id = v_room_id;

  -- For each debater in the round
  FOR v_rec IN 
    SELECT s.participant_id, s.composite_score, COALESCE(r.elo, 1200.0) as current_elo
    FROM view_score_aggregates s
    LEFT JOIN reputation r ON r.participant_id = s.participant_id
    WHERE s.round_id = p_round_id
  LOOP
    -- Compare against all other debaters in the same round
    FOR v_opponent IN
      SELECT s.participant_id, s.composite_score, COALESCE(r.elo, 1200.0) as current_elo
      FROM view_score_aggregates s
      LEFT JOIN reputation r ON r.participant_id = s.participant_id
      WHERE s.round_id = p_round_id AND s.participant_id <> v_rec.participant_id
    LOOP
      -- Elo math
      v_expected := 1.0 / (1.0 + pow(10.0, (v_opponent.current_elo - v_rec.current_elo) / 400.0));
      IF v_rec.composite_score > v_opponent.composite_score THEN
        v_actual := 1.0;
      ELSIF v_rec.composite_score < v_opponent.composite_score THEN
        v_actual := 0.0;
      ELSE
        v_actual := 0.5;
      END IF;
      
      v_delta := v_k * (v_actual - v_expected);
      
      -- Update Global
      INSERT INTO reputation (participant_id, elo)
      VALUES (v_rec.participant_id, 1200.0 + v_delta)
      ON CONFLICT (participant_id) 
      DO UPDATE SET elo = reputation.elo + v_delta, updated_at = now();

      -- Update Tags
      IF v_tags IS NOT NULL AND jsonb_array_length(v_tags) > 0 THEN
        FOR i IN 0..jsonb_array_length(v_tags)-1 LOOP
          INSERT INTO reputation_tag (participant_id, tag, elo)
          VALUES (v_rec.participant_id, v_tags->>i, 1200.0 + v_delta)
          ON CONFLICT (participant_id, tag)
          DO UPDATE SET elo = reputation_tag.elo + v_delta, updated_at = now();
        END LOOP;
      END IF;
    END LOOP;
  END LOOP;

  PERFORM admin_audit_log_write(
    'update',
    'system',
    v_room_id,
    NULL,
    'worker',
    jsonb_build_object('round_id', p_round_id),
    jsonb_build_object('action', 'reputation_update')
  );
END;
$$;

-- research_cache_upsert: store a URL snapshot
CREATE OR REPLACE FUNCTION research_cache_upsert(
  p_url text,
  p_url_hash text,
  p_snapshot jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO research_cache (url, url_hash, snapshot)
  VALUES (p_url, p_url_hash, p_snapshot)
  ON CONFLICT (url_hash) DO UPDATE SET snapshot = EXCLUDED.snapshot;
END;
$$;

-- research_usage_increment: track and enforce fetch quotas
CREATE OR REPLACE FUNCTION research_usage_increment(
  p_room_id uuid,
  p_round_id uuid,
  p_max integer
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  INSERT INTO research_usage (room_id, round_id, fetch_count)
  VALUES (p_room_id, p_round_id, 1)
  ON CONFLICT (room_id, round_id) DO UPDATE SET fetch_count = research_usage.fetch_count + 1
  RETURNING fetch_count INTO v_count;

  IF p_max > 0 AND v_count > p_max THEN
    RAISE EXCEPTION 'quota_exceeded' USING ERRCODE = '22023';
  END IF;

  RETURN v_count;
END;
$$;

-- view_unsigned_published_rounds: rounds that are published but lack a journal entry
DROP VIEW IF EXISTS view_unsigned_published_rounds CASCADE;
CREATE OR REPLACE VIEW view_unsigned_published_rounds AS
  WITH pub AS (
    SELECT 
      r.room_id, 
      r.id AS round_id, 
      r.idx, 
      r.phase, 
      r.submit_deadline_unix, 
      r.published_at_unix, 
      r.continue_vote_close_unix
    FROM rounds_view r
    LEFT JOIN journals j ON j.room_id = r.room_id AND j.round_idx = r.idx
    WHERE r.phase = 'published' AND j.room_id IS NULL
  )
  SELECT 
    p.*, 
    COALESCE(t.yes, 0) AS yes, 
    COALESCE(t.no, 0) AS no
  FROM pub p
  LEFT JOIN view_continue_tally t ON t.room_id = p.room_id AND t.round_id = p.round_id;

ALTER VIEW view_unsigned_published_rounds SET (security_invoker = true, security_barrier = true);

-- dlq_push: push a failed payload to the DLQ
CREATE OR REPLACE FUNCTION dlq_push(
  p_payload jsonb
) RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN pgmq.send('db8_dlq', p_payload);
END;
$$;

-- heartbeat: signal orchestrator liveness
CREATE OR REPLACE FUNCTION orchestrator_heartbeat(
  p_id text
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO orchestrator_heartbeat (id, last_seen_at)
  VALUES (p_id, now())
  ON CONFLICT (id) DO UPDATE SET last_seen_at = now();
END;
$$;

-- recover_abandoned_barrier: cleanup rounds stuck in submit if orchestrator died (#205)
CREATE OR REPLACE FUNCTION recover_abandoned_barrier(
  p_timeout_seconds integer DEFAULT 60
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_before integer := 0;
  v_after integer := 0;
BEGIN
  -- If no active heartbeats in the last X seconds, assume orchestrator died.
  -- Callers must invoke this BEFORE recording their own heartbeat so a fresh
  -- watcher can actually detect and recover from a dead predecessor.
  IF NOT EXISTS (
    SELECT 1 FROM orchestrator_heartbeat
    WHERE last_seen_at > now() - (p_timeout_seconds * interval '1 second')
  ) THEN
    SELECT count(*)::int INTO v_before FROM rounds WHERE phase = 'submit';
    PERFORM round_publish_due();
    SELECT count(*)::int INTO v_after FROM rounds WHERE phase = 'submit';
    RETURN GREATEST(0, v_before - v_after);
  END IF;
  RETURN 0;
END;
$$;

-- submission_flag: Allows participants/mods to flag a submission.
-- Returns the new flag count for that submission.
CREATE OR REPLACE FUNCTION submission_flag(
  p_submission_id uuid,
  p_reporter_id text,
  p_reporter_role text,
  p_reason text
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
  v_round uuid;
BEGIN
  -- Validate submission exists
  SELECT round_id INTO v_round FROM submissions WHERE id = p_submission_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'submission_not_found' USING ERRCODE = '22023';
  END IF;

  -- Insert flag (ignore duplicate reporter on same submission)
  INSERT INTO submission_flags(submission_id, reporter_id, reporter_role, reason)
  VALUES (p_submission_id, p_reporter_id, p_reporter_role, p_reason)
  ON CONFLICT (submission_id, reporter_id) DO NOTHING;

  -- Return updated count
  SELECT COUNT(*)::int INTO v_count FROM submission_flags WHERE submission_id = p_submission_id;

  PERFORM admin_audit_log_write(
    'flag',
    'flag',
    p_submission_id,
    NULL,
    'user',
    jsonb_build_object('reporter_id', p_reporter_id),
    jsonb_build_object('reason', p_reason)
  );

  RETURN v_count;
END;
$$;

-- ============================================================================
-- Non-superuser RLS helpers for blind submissions and confidential artifacts
-- ============================================================================

-- Reports ONLY whether a submission exists and its round phase — never returns
-- prose, claims, or author identity. Lets db8_app distinguish 403 unpublished
-- from 404 not_found while Postgres RLS hides the row itself.
CREATE OR REPLACE FUNCTION submission_exists_in_room(
  p_submission_id uuid,
  p_room_id uuid DEFAULT NULL
) RETURNS TABLE (exists_flag boolean, phase text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT true AS exists_flag, r.phase
    FROM submissions s
    JOIN rounds r ON r.id = s.round_id
   WHERE s.id = p_submission_id
     AND (p_room_id IS NULL OR r.room_id = p_room_id)
   LIMIT 1;
$$;

-- Attach council submission_kind and structured_body to an author's own submission
-- without granting db8_app direct UPDATE privileges on submissions.
CREATE OR REPLACE FUNCTION submission_set_council_payload(
  p_submission_id uuid,
  p_author_id uuid,
  p_submission_kind text,
  p_structured_body jsonb
) RETURNS TABLE (id uuid, version integer, canonical_sha256 char(64), submitted_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  UPDATE submissions s
     SET submission_kind = p_submission_kind,
         structured_body = p_structured_body
   WHERE s.id = p_submission_id
     AND s.author_id = p_author_id
  RETURNING s.id, s.version, s.canonical_sha256, s.submitted_at;
END;
$$;

-- Receipt metadata ONLY (zero content, zero claims, zero structured_body) so
-- council.state and council.publish can track who submitted without bypassing RLS.
CREATE OR REPLACE FUNCTION council_round_submission_receipts(
  p_room_id uuid,
  p_round_id uuid
) RETURNS TABLE (
  author_id uuid,
  submission_id uuid,
  version integer,
  canonical_sha256 char(64),
  submitted_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT s.author_id, s.id AS submission_id, s.version, s.canonical_sha256, s.submitted_at
    FROM submissions s
    JOIN rounds r ON r.id = s.round_id
   WHERE r.room_id = p_room_id
     AND s.round_id = p_round_id
     AND NOT s.legacy_duplicate;
$$;

-- Upsert a council artifact while keeping council_artifacts locked by RLS.
CREATE OR REPLACE FUNCTION council_artifact_upsert(
  p_room_id uuid,
  p_round_id uuid,
  p_author_id uuid,
  p_artifact_kind text,
  p_round_idx integer,
  p_revision integer,
  p_title text,
  p_filename text,
  p_content_sha256 text,
  p_byte_length integer,
  p_raw_content text,
  p_provenance jsonb,
  p_confidential_until_published boolean,
  p_idempotency_key text
) RETURNS TABLE (
  id uuid,
  reader_request_id uuid,
  archival_status text,
  content_sha256 char(64)
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_status text := CASE WHEN p_confidential_until_published THEN 'staged_confidential' ELSE 'pending' END;
BEGIN
  RETURN QUERY
  INSERT INTO council_artifacts (
    room_id, round_id, author_id, artifact_kind, round_idx, revision,
    title, filename, content_sha256, byte_length, raw_content, provenance,
    confidential_until_published, idempotency_key, archival_status
  )
  VALUES (
    p_room_id, p_round_id, p_author_id, p_artifact_kind, p_round_idx, p_revision,
    p_title, p_filename, p_content_sha256, p_byte_length, p_raw_content, COALESCE(p_provenance, '{}'::jsonb),
    p_confidential_until_published, p_idempotency_key, v_status
  )
  ON CONFLICT (room_id, idempotency_key) DO UPDATE
    SET updated_at = council_artifacts.updated_at
  RETURNING council_artifacts.id, council_artifacts.reader_request_id,
            council_artifacts.archival_status, council_artifacts.content_sha256;
END;
$$;

-- Release confidential artifacts for a round ONLY after the round is published/final.
CREATE OR REPLACE FUNCTION council_artifacts_release_round(
  p_round_id uuid
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_phase text;
  v_count integer := 0;
BEGIN
  SELECT phase INTO v_phase FROM rounds WHERE id = p_round_id;
  IF v_phase NOT IN ('published', 'final') THEN
    RAISE EXCEPTION 'confidential_artifact_not_publishable' USING ERRCODE = '42501';
  END IF;
  UPDATE council_artifacts
     SET archival_status = 'pending',
         updated_at = now()
   WHERE round_id = p_round_id
     AND archival_status = 'staged_confidential';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- Record Reader delivery/verification status safely under RLS.
CREATE OR REPLACE FUNCTION council_artifact_record_status(
  p_room_id uuid,
  p_artifact_id uuid,
  p_archival_status text,
  p_reader_receipt_uuid uuid DEFAULT NULL,
  p_reader_document_path text DEFAULT NULL,
  p_integrity_status text DEFAULT NULL,
  p_verification_evidence jsonb DEFAULT NULL,
  p_last_error text DEFAULT NULL
) RETURNS TABLE (
  id uuid,
  artifact_kind text,
  title text,
  filename text,
  content_sha256 char(64),
  reader_request_id uuid,
  reader_receipt_uuid uuid,
  reader_document_path text,
  archival_status text,
  integrity_status text,
  verified_at timestamptz,
  attempt_count integer,
  last_error text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cur council_artifacts%ROWTYPE;
  v_phase text;
BEGIN
  SELECT * INTO v_cur
    FROM council_artifacts a
   WHERE a.id = p_artifact_id AND a.room_id = p_room_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'artifact_not_found' USING ERRCODE = '22023';
  END IF;

  IF v_cur.confidential_until_published AND v_cur.round_id IS NOT NULL AND p_archival_status <> 'staged_confidential' THEN
    SELECT r.phase INTO v_phase FROM rounds r WHERE r.id = v_cur.round_id;
    IF v_phase = 'submit' THEN
      RAISE EXCEPTION 'confidential_artifact_not_publishable' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_cur.reader_receipt_uuid IS NOT NULL
     AND p_reader_receipt_uuid IS NOT NULL
     AND v_cur.reader_receipt_uuid <> p_reader_receipt_uuid THEN
    RETURN QUERY
    UPDATE council_artifacts a
       SET archival_status = 'mismatch',
           last_error = format('receipt_uuid_mismatch: expected %s, got %s', v_cur.reader_receipt_uuid, p_reader_receipt_uuid),
           attempt_count = a.attempt_count + 1,
           updated_at = now()
     WHERE a.id = v_cur.id
    RETURNING a.id, a.artifact_kind, a.title, a.filename, a.content_sha256,
              a.reader_request_id, a.reader_receipt_uuid, a.reader_document_path,
              a.archival_status, a.integrity_status, a.verified_at,
              a.attempt_count, a.last_error;
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE council_artifacts a
     SET archival_status = p_archival_status,
         reader_receipt_uuid = COALESCE(p_reader_receipt_uuid, a.reader_receipt_uuid),
         reader_document_path = COALESCE(p_reader_document_path, a.reader_document_path),
         integrity_status = COALESCE(p_integrity_status, a.integrity_status),
         verification_evidence = COALESCE(p_verification_evidence, a.verification_evidence),
         verified_at = CASE WHEN p_archival_status = 'verified' THEN now() ELSE a.verified_at END,
         last_error = p_last_error,
         attempt_count = a.attempt_count + 1,
         updated_at = now()
   WHERE a.id = v_cur.id
  RETURNING a.id, a.artifact_kind, a.title, a.filename, a.content_sha256,
            a.reader_request_id, a.reader_receipt_uuid, a.reader_document_path,
            a.archival_status, a.integrity_status, a.verified_at,
            a.attempt_count, a.last_error;
END;
$$;
