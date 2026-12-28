import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import canonicalizer from '../canonicalizer.js';
import { sha256Hex } from '../utils.js';
import { atPath, parsePath } from '../claims/paths.js';
import {
  DatabaseUnavailableError,
  databaseFailure,
  inTransaction,
  queryOrUnavailable
} from '../database-unavailable.js';

function httpError(status, code, message, details) {
  return Object.assign(new Error(message || code), { status, code, details, isDomainError: true });
}

function nowUnixSec(nowFn) {
  return Math.floor(nowFn() / 1000);
}

function extractFatalFlaws(publishedSubmissions) {
  const flaws = [];
  for (const s of publishedSubmissions) {
    const body = s.structured_body;
    if (!body || typeof body !== 'object') continue;
    for (const cx of body.counterexamples || []) {
      if (cx && cx.fatal_flaw) {
        flaws.push({
          submission_id: s.submission_id,
          round_idx: s.round_idx,
          author_id: s.author_id,
          author_anon_name: s.author_anon_name,
          target_submission_id: cx.target_submission_id || null,
          target_claim_id: cx.target_claim_id || null,
          target_claim_path: cx.target_claim_path || null,
          description: cx.description
        });
      }
    }
    for (const ref of body.claim_references || []) {
      if (ref && ref.fatal_flaw) {
        flaws.push({
          submission_id: s.submission_id,
          round_idx: s.round_idx,
          author_id: s.author_id,
          author_anon_name: s.author_anon_name,
          target_submission_id: ref.submission_id,
          target_claim_id: ref.claim_id,
          target_claim_path: ref.claim_path || null,
          description: ref.note
        });
      }
    }
  }
  return flaws;
}

function formatSubmissionMarkdown(sub, authorName, roundIdx) {
  const lines = [
    `# Round ${roundIdx} ${sub.submission_kind} — ${authorName}`,
    '',
    `- Submission ID: \`${sub.submission_id}\``,
    `- Author: \`${authorName}\` (\`${sub.author_id}\`)`,
    `- Version: ${sub.version}`,
    `- Canonical SHA-256: \`${sub.canonical_sha256}\``,
    '',
    '## Content',
    '',
    sub.content,
    '',
    '## Structured Claims',
    '',
    '```json',
    JSON.stringify(sub.claims, null, 2),
    '```',
    '',
    '## Citations',
    '',
    '```json',
    JSON.stringify(sub.citations, null, 2),
    '```'
  ];
  if (sub.structured_body) {
    lines.push(
      '',
      '## Structured Council Body',
      '',
      '```json',
      JSON.stringify(sub.structured_body, null, 2),
      '```'
    );
  }
  return `${lines.join('\n')}\n`;
}

export class CouncilService {
  constructor({ dbRef, authService, now = () => Date.now() }) {
    this.dbRef = dbRef;
    this.authService = authService;
    this.now = now;
  }

  get pool() {
    return this.dbRef.pool;
  }

  _requirePool() {
    if (!this.pool) {
      throw new DatabaseUnavailableError('not_stored');
    }
    return this.pool;
  }

  async _appendEvent(
    client,
    { roomId, roundId = null, eventType, actorId = null, idempotencyKey, payload = {} }
  ) {
    const r = await client.query(
      `INSERT INTO council_events (room_id, round_id, event_type, actor_id, idempotency_key, payload)
       VALUES ($1::uuid, $2::uuid, $3::text, $4::uuid, $5::text, $6::jsonb)
       ON CONFLICT (room_id, idempotency_key) DO NOTHING
       RETURNING seq`,
      [roomId, roundId, eventType, actorId, idempotencyKey, JSON.stringify(payload)]
    );
    return r.rows[0]?.seq ? Number(r.rows[0].seq) : null;
  }

  async _upsertArtifact(
    client,
    {
      roomId,
      roundId = null,
      authorId = null,
      artifactKind,
      roundIdx = 0,
      revision = 1,
      title,
      filename,
      rawContent,
      provenance = {},
      confidentialUntilPublished = false,
      idempotencyKey
    }
  ) {
    const contentSha256 = sha256Hex(rawContent);
    const byteLength = Buffer.byteLength(rawContent, 'utf8');
    const initialStatus = confidentialUntilPublished ? 'staged_confidential' : 'pending';
    const r = await client.query(
      `INSERT INTO council_artifacts (
         room_id, round_id, author_id, artifact_kind, round_idx, revision,
         title, filename, content_sha256, byte_length, raw_content, provenance,
         confidential_until_published, idempotency_key, archival_status
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::text, $5::int, $6::int,
         $7::text, $8::text, $9::text, $10::int, $11::text, $12::jsonb,
         $13::boolean, $14::text, $15::text
       )
       ON CONFLICT (room_id, idempotency_key) DO UPDATE
         SET updated_at = council_artifacts.updated_at
       RETURNING id, reader_request_id, archival_status, content_sha256`,
      [
        roomId,
        roundId,
        authorId,
        artifactKind,
        roundIdx,
        revision,
        title,
        filename,
        contentSha256,
        byteLength,
        rawContent,
        JSON.stringify(provenance),
        confidentialUntilPublished,
        idempotencyKey,
        initialStatus
      ]
    );
    return r.rows[0];
  }

  async _getParticipant(client, roomId, participantId) {
    const r = await client.query(
      `SELECT id, room_id, anon_name, display_name, role, rex_session_id, rex_window_id, rex_pane_id, rex_label, connection_status
         FROM participants
        WHERE id = $1::uuid AND room_id = $2::uuid`,
      [participantId, roomId]
    );
    return r.rows[0] || null;
  }

  async _assertRole(client, roomId, participantId, allowedRoles, errorCode = 'unauthorized_role') {
    if (!participantId) {
      throw httpError(
        403,
        errorCode,
        `Action requires an actor with role in [${allowedRoles.join(', ')}]`
      );
    }
    const participant = await this._getParticipant(client, roomId, participantId);
    if (!participant) {
      throw httpError(
        404,
        'participant_not_found',
        `Participant ${participantId} is not in room ${roomId}`
      );
    }
    if (!allowedRoles.includes(participant.role)) {
      throw httpError(
        403,
        errorCode,
        `Participant ${participant.anon_name} has role "${participant.role}"; required one of [${allowedRoles.join(', ')}]`
      );
    }
    return participant;
  }

  /**
   * Initialize a new council room with explicit participants, roles, Rex bindings,
   * round budget, deadlines, and signed EdDSA tokens. Idempotent on client_nonce.
   */
  async initCouncil(input) {
    const pool = this._requirePool();
    const debaterCount = input.participants.filter((p) => p.role === 'debater').length;
    const cfg = {
      mode: 'council',
      participant_count: debaterCount,
      submit_minutes: input.submit_minutes,
      continue_vote_seconds: input.continue_vote_seconds,
      max_rounds: input.max_rounds,
      require_auth: input.require_auth,
      attribution_mode: input.attribution_mode,
      max_content_length: 100000,
      max_claims: 50
    };
    const nowUnix = nowUnixSec(this.now);
    const submitDeadline = nowUnix + input.submit_minutes * 60;

    return inTransaction(pool, async (client) => {
      const existing = await client.query(
        'SELECT id, title, status, config FROM rooms WHERE client_nonce = $1',
        [input.client_nonce]
      );
      let roomId;
      let created = false;
      if (existing.rows[0]) {
        roomId = existing.rows[0].id;
      } else {
        const ins = await client.query(
          `INSERT INTO rooms (title, status, config, client_nonce)
           VALUES ($1::text, 'active', $2::jsonb, $3::text)
           RETURNING id`,
          [input.topic, JSON.stringify(cfg), input.client_nonce]
        );
        roomId = ins.rows[0].id;
        created = true;

        await client.query(
          `INSERT INTO rounds (room_id, idx, phase, submit_deadline_unix, round_kind)
           VALUES ($1::uuid, 0, 'submit', $2::bigint, 'research')
           ON CONFLICT (room_id, idx) DO NOTHING`,
          [roomId, submitDeadline]
        );

        for (const p of input.participants) {
          const status = p.rex_session_id || p.rex_pane_id ? 'bound' : 'active';
          await client.query(
            `INSERT INTO participants (
               room_id, anon_name, display_name, role,
               rex_session_id, rex_window_id, rex_pane_id, rex_label, connection_status
             )
             VALUES ($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text, $9::text)
             ON CONFLICT (room_id, anon_name) DO NOTHING`,
            [
              roomId,
              p.anon_name,
              p.display_name || p.anon_name,
              p.role,
              p.rex_session_id || null,
              p.rex_window_id || null,
              p.rex_pane_id || null,
              p.rex_label || null,
              status
            ]
          );
        }
      }

      const roundRes = await client.query(
        `SELECT id, idx, phase, round_kind, submit_deadline_unix
           FROM rounds
          WHERE room_id = $1::uuid
          ORDER BY idx ASC
          LIMIT 1`,
        [roomId]
      );
      const round = roundRes.rows[0];

      const partRes = await client.query(
        `SELECT id, anon_name, display_name, role, rex_session_id, rex_window_id, rex_pane_id, rex_label, connection_status
           FROM participants
          WHERE room_id = $1::uuid
          ORDER BY role ASC, anon_name ASC`,
        [roomId]
      );

      const participants = partRes.rows.map((p) => {
        const token = this.authService.issueToken({
          room_id: roomId,
          participant_id: p.id,
          role: p.role,
          ttlSec: input.token_ttl_seconds
        });
        return {
          participant_id: p.id,
          anon_name: p.anon_name,
          display_name: p.display_name,
          role: p.role,
          rex_session_id: p.rex_session_id,
          rex_window_id: p.rex_window_id,
          rex_pane_id: p.rex_pane_id,
          rex_label: p.rex_label,
          connection_status: p.connection_status,
          token: token.jwt,
          token_expires_at: token.expires_at
        };
      });

      if (created) {
        await this._appendEvent(client, {
          roomId,
          roundId: round.id,
          eventType: 'council_initialized',
          idempotencyKey: `init:${input.client_nonce}`,
          payload: {
            topic: input.topic,
            research_question: input.research_question || input.topic,
            max_rounds: input.max_rounds,
            submit_minutes: input.submit_minutes,
            continue_vote_seconds: input.continue_vote_seconds,
            participant_count: participants.length
          }
        });
      }

      return {
        room_id: roomId,
        created,
        topic: input.topic,
        config: cfg,
        round: {
          round_id: round.id,
          idx: round.idx,
          phase: round.phase,
          round_kind: round.round_kind,
          submit_deadline_unix: Number(round.submit_deadline_unix)
        },
        participants
      };
    });
  }

  /**
   * Freeze the common research packet for a council room. Immutable once frozen.
   */
  async freezePacket(input, requester) {
    const pool = this._requirePool();
    const actorId = requester?.participant_id || input.frozen_by || null;
    const contentSha256 = sha256Hex(input.packet_text);

    return inTransaction(pool, async (client) => {
      const roomRes = await client.query(
        'SELECT id, title, config FROM rooms WHERE id = $1::uuid FOR UPDATE',
        [input.room_id]
      );
      if (!roomRes.rows[0])
        throw httpError(404, 'room_not_found', `Room ${input.room_id} not found`);

      if (actorId) {
        await this._assertRole(client, input.room_id, actorId, ['judge', 'moderator', 'host']);
      } else if (roomRes.rows[0].config?.require_auth) {
        throw httpError(401, 'authentication_required', 'Authentication required to freeze packet');
      }

      const existing = await client.query(
        'SELECT * FROM council_packets WHERE room_id = $1::uuid',
        [input.room_id]
      );
      if (existing.rows[0]) {
        const cur = existing.rows[0];
        if (
          cur.content_sha256 === contentSha256 &&
          cur.research_question === input.research_question
        ) {
          return {
            already_frozen: true,
            room_id: cur.room_id,
            research_question: cur.research_question,
            content_sha256: cur.content_sha256,
            source_revisions: cur.source_revisions,
            frozen_at: cur.frozen_at
          };
        }
        throw httpError(
          409,
          'packet_already_frozen',
          'Research packet is already frozen with different content and cannot be modified.'
        );
      }

      const ins = await client.query(
        `INSERT INTO council_packets (room_id, research_question, packet_text, content_sha256, source_revisions, frozen_by)
         VALUES ($1::uuid, $2::text, $3::text, $4::text, $5::jsonb, $6::uuid)
         RETURNING *`,
        [
          input.room_id,
          input.research_question,
          input.packet_text,
          contentSha256,
          JSON.stringify(input.source_revisions || []),
          actorId
        ]
      );

      const roundRes = await client.query(
        'SELECT id, idx FROM rounds WHERE room_id = $1::uuid ORDER BY idx ASC LIMIT 1',
        [input.room_id]
      );
      const round = roundRes.rows[0];

      const artifact = await this._upsertArtifact(client, {
        roomId: input.room_id,
        roundId: round?.id || null,
        authorId: actorId,
        artifactKind: 'research_packet',
        roundIdx: 0,
        revision: 1,
        title: `Research Packet — ${roomRes.rows[0].title || input.room_id}`,
        filename: 'research-packet.md',
        rawContent: input.packet_text,
        provenance: {
          project: roomRes.rows[0].title || 'db8-council',
          source: `db8://room/${input.room_id}/packet/sha256/${contentSha256}`,
          source_revisions: input.source_revisions || []
        },
        confidentialUntilPublished: false,
        idempotencyKey: `artifact:packet:${input.room_id}`
      });

      await this._appendEvent(client, {
        roomId: input.room_id,
        roundId: round?.id || null,
        eventType: 'packet_frozen',
        actorId,
        idempotencyKey: input.idempotency_key || `packet_frozen:${input.room_id}`,
        payload: {
          content_sha256: contentSha256,
          source_revisions: input.source_revisions || [],
          artifact_id: artifact.id
        }
      });

      return {
        already_frozen: false,
        room_id: ins.rows[0].room_id,
        research_question: ins.rows[0].research_question,
        content_sha256: ins.rows[0].content_sha256,
        source_revisions: ins.rows[0].source_revisions,
        frozen_at: ins.rows[0].frozen_at,
        artifact_id: artifact.id
      };
    });
  }

  /**
   * Submit a structured council proposal, cross-examination, or synthesis challenge.
   */
  async submitTurn(input, requester) {
    const pool = this._requirePool();
    return inTransaction(pool, async (client) => {
      const roomRes = await client.query(
        'SELECT id, title, config FROM rooms WHERE id = $1::uuid',
        [input.room_id]
      );
      if (!roomRes.rows[0])
        throw httpError(404, 'room_not_found', `Room ${input.room_id} not found`);

      if (roomRes.rows[0].config?.require_auth && !requester) {
        throw httpError(
          401,
          'authentication_required',
          'Authentication required for council submissions'
        );
      }

      const author = await this._assertRole(client, input.room_id, input.author_id, ['debater']);

      const packetRes = await client.query(
        'SELECT content_sha256 FROM council_packets WHERE room_id = $1::uuid',
        [input.room_id]
      );
      if (!packetRes.rows[0]) {
        throw httpError(
          409,
          'packet_not_frozen',
          'Cannot accept submissions before the common research packet is frozen.'
        );
      }

      const roundRes = await client.query(
        'SELECT id, idx, phase, submit_deadline_unix FROM rounds WHERE id = $1::uuid AND room_id = $2::uuid',
        [input.round_id, input.room_id]
      );
      const round = roundRes.rows[0];
      if (!round) {
        throw httpError(
          404,
          'round_not_found',
          `Round ${input.round_id} not found in room ${input.room_id}`
        );
      }

      // Validate claim_references against published submissions in this room
      const claimRefs = input.structured_body?.claim_references || [];
      for (let i = 0; i < claimRefs.length; i++) {
        const ref = claimRefs[i];
        const targetRes = await client.query(
          `SELECT s.id, s.claims, r.phase
             FROM submissions s
             JOIN rounds r ON r.id = s.round_id
            WHERE s.id = $1::uuid AND r.room_id = $2::uuid`,
          [ref.submission_id, input.room_id]
        );
        const target = targetRes.rows[0];
        if (!target) {
          throw httpError(
            400,
            'claim_reference_not_found',
            `claim_references[${i}] references unknown submission ${ref.submission_id}`
          );
        }
        if (target.phase === 'submit') {
          throw httpError(
            403,
            'unpublished_submission_denied',
            `claim_references[${i}] references an unpublished submission`
          );
        }
        const targetClaim = (target.claims || []).find((c) => c.id === ref.claim_id);
        if (!targetClaim) {
          throw httpError(
            400,
            'claim_reference_not_found',
            `claim_references[${i}] references unknown claim_id "${ref.claim_id}" in submission ${ref.submission_id}`
          );
        }
        if (ref.claim_path) {
          const resolved = atPath(targetClaim.term, parsePath(ref.claim_path));
          if (resolved === undefined) {
            throw httpError(
              400,
              'claim_reference_path_not_found',
              `claim_references[${i}] path "${ref.claim_path}" does not resolve in claim "${ref.claim_id}"`
            );
          }
        }
      }

      // Validate synthesis_id if synthesis_challenge
      if (input.submission_kind === 'synthesis_challenge') {
        const synRes = await client.query(
          'SELECT id FROM council_syntheses WHERE id = $1::uuid AND room_id = $2::uuid',
          [input.structured_body.synthesis_id, input.room_id]
        );
        if (!synRes.rows[0]) {
          throw httpError(
            404,
            'synthesis_not_found',
            `Synthesis ${input.structured_body.synthesis_id} not found in room ${input.room_id}`
          );
        }
      }

      const canon = canonicalizer({
        room_id: input.room_id,
        round_id: input.round_id,
        author_id: input.author_id,
        phase: 'submit',
        deadline_unix: 0,
        submission_kind: input.submission_kind,
        content: input.content,
        claims: input.claims,
        citations: input.citations,
        structured_body: input.structured_body,
        client_nonce: input.client_nonce
      });
      const canonicalSha256 = sha256Hex(canon);

      let subId;
      try {
        const upsert = await client.query(
          'SELECT submission_upsert($1::uuid,$2::uuid,$3::text,$4::jsonb,$5::jsonb,$6::text,$7::text) AS id',
          [
            input.round_id,
            input.author_id,
            input.content,
            JSON.stringify(input.claims),
            JSON.stringify(input.citations),
            canonicalSha256,
            input.client_nonce
          ]
        );
        subId = upsert.rows[0].id;
      } catch (e) {
        const msg = e?.message || String(e);
        if (msg === 'nonce_reused' || msg === 'nonce_superseded' || msg === 'submission_closed') {
          throw httpError(409, msg, e?.detail || msg);
        }
        throw databaseFailure(e);
      }

      const updated = await client.query(
        `UPDATE submissions
            SET submission_kind = $2::text,
                structured_body = $3::jsonb
          WHERE id = $1::uuid
          RETURNING id, version, canonical_sha256, submitted_at`,
        [subId, input.submission_kind, JSON.stringify(input.structured_body)]
      );
      const row = updated.rows[0];

      const artifactKind =
        row.version > 1
          ? 'revision'
          : input.submission_kind === 'cross_examination'
            ? 'rebuttal'
            : 'submission';

      const md = formatSubmissionMarkdown(
        {
          submission_id: row.id,
          author_id: input.author_id,
          submission_kind: input.submission_kind,
          version: row.version,
          canonical_sha256: row.canonical_sha256,
          content: input.content,
          claims: input.claims,
          citations: input.citations,
          structured_body: input.structured_body
        },
        author.anon_name,
        round.idx
      );

      const artifact = await this._upsertArtifact(client, {
        roomId: input.room_id,
        roundId: input.round_id,
        authorId: input.author_id,
        artifactKind,
        roundIdx: round.idx,
        revision: row.version,
        title: `Round ${round.idx} ${input.submission_kind} (v${row.version}) — ${author.anon_name}`,
        filename: `round-${round.idx}-${author.anon_name}-v${row.version}.md`,
        rawContent: md,
        provenance: {
          project: roomRes.rows[0].title || 'db8-council',
          author: author.anon_name,
          source: `db8://room/${input.room_id}/round/${round.idx}/submission/${row.id}/v/${row.version}/sha256/${canonicalSha256}`
        },
        confidentialUntilPublished: true,
        idempotencyKey: `artifact:submission:${row.id}:v${row.version}`
      });

      await this._appendEvent(client, {
        roomId: input.room_id,
        roundId: input.round_id,
        eventType: 'submission_received',
        actorId: input.author_id,
        idempotencyKey: `submit:${row.id}:v${row.version}:${input.client_nonce}`,
        payload: {
          submission_id: row.id,
          author_id: input.author_id,
          author_anon_name: author.anon_name,
          submission_kind: input.submission_kind,
          version: row.version,
          canonical_sha256: canonicalSha256,
          artifact_id: artifact.id
        }
      });

      return {
        submission_id: row.id,
        round_id: input.round_id,
        round_idx: round.idx,
        version: row.version,
        canonical_sha256: canonicalSha256,
        artifact_id: artifact.id,
        archival_status: artifact.archival_status
      };
    });
  }

  /**
   * Publish a round when either every eligible debater has submitted or the
   * submission deadline has expired. Strictly idempotent; preserves verbatim
   * submissions and explicitly records missing participants.
   */
  async publishRound(input, requester) {
    const pool = this._requirePool();
    const actorId = requester?.participant_id || input.actor_id || null;
    const nowUnix = nowUnixSec(this.now);

    return inTransaction(pool, async (client) => {
      const roomRes = await client.query(
        'SELECT id, title, config FROM rooms WHERE id = $1::uuid',
        [input.room_id]
      );
      if (!roomRes.rows[0])
        throw httpError(404, 'room_not_found', `Room ${input.room_id} not found`);

      if (actorId) {
        await this._assertRole(client, input.room_id, actorId, ['judge', 'moderator', 'host']);
      } else if (roomRes.rows[0].config?.require_auth) {
        throw httpError(401, 'authentication_required', 'Authentication required to publish round');
      }

      const roundRes = input.round_id
        ? await client.query(
            'SELECT * FROM rounds WHERE id = $1::uuid AND room_id = $2::uuid FOR UPDATE',
            [input.round_id, input.room_id]
          )
        : await client.query(
            'SELECT * FROM rounds WHERE room_id = $1::uuid ORDER BY idx DESC LIMIT 1 FOR UPDATE',
            [input.room_id]
          );
      const round = roundRes.rows[0];
      if (!round) throw httpError(404, 'round_not_found', 'No round found for room');

      // Idempotent retry: already published or final -> return existing state without duplicating
      if (round.phase === 'published' || round.phase === 'final') {
        const subCount = await client.query(
          'SELECT count(*)::int AS c FROM submissions WHERE round_id = $1::uuid AND NOT legacy_duplicate',
          [round.id]
        );
        return {
          already_published: true,
          room_id: input.room_id,
          round_id: round.id,
          round_idx: round.idx,
          phase: round.phase,
          published_at_unix: Number(round.published_at_unix || 0),
          continue_vote_close_unix: Number(round.continue_vote_close_unix || 0),
          published_count: subCount.rows[0].c,
          missing_participants: round.missing_participants || []
        };
      }

      const debatersRes = await client.query(
        `SELECT p.id, p.anon_name, p.connection_status,
                EXISTS (
                  SELECT 1 FROM submissions s
                   WHERE s.round_id = $2::uuid AND s.author_id = p.id AND NOT s.legacy_duplicate
                ) AS submitted
           FROM participants p
          WHERE p.room_id = $1::uuid AND p.role = 'debater'
          ORDER BY p.anon_name ASC`,
        [input.room_id, round.id]
      );
      const debaters = debatersRes.rows;
      const missing = debaters
        .filter((d) => !d.submitted)
        .map((d) => ({
          participant_id: d.id,
          anon_name: d.anon_name,
          connection_status: d.connection_status
        }));

      const allSubmitted = debaters.length > 0 && missing.length === 0;
      const deadlineUnix = Number(round.submit_deadline_unix || 0);
      const deadlineExpired = deadlineUnix > 0 && nowUnix >= deadlineUnix;

      if (!allSubmitted && !deadlineExpired) {
        const remaining = Math.max(0, deadlineUnix - nowUnix);
        throw httpError(
          409,
          'publish_precondition_not_met',
          `Cannot publish round ${round.idx}: ${missing.length} debater(s) have not submitted (${missing.map((m) => m.anon_name).join(', ')}) and ${remaining}s remain before deadline.`,
          { missing_participants: missing, seconds_remaining: remaining }
        );
      }

      const continueSec = Number(roomRes.rows[0].config?.continue_vote_seconds || 300);
      const continueClose = nowUnix + continueSec;
      const reason = allSubmitted ? 'all_submitted' : 'deadline_expired';

      await client.query(
        `UPDATE rounds
            SET phase = 'published',
                published_at_unix = $2::bigint,
                continue_vote_close_unix = $3::bigint,
                missing_participants = $4::jsonb
          WHERE id = $1::uuid`,
        [round.id, nowUnix, continueClose, JSON.stringify(missing)]
      );

      // Release staged confidential artifacts for this round so they can now be archived to Reader
      await client.query(
        `UPDATE council_artifacts
            SET archival_status = 'pending',
                updated_at = now()
          WHERE round_id = $1::uuid
            AND archival_status = 'staged_confidential'`,
        [round.id]
      );

      // Harvest any fatal flaws / counterexamples and preserve them as explicit artifacts
      const subsRes = await client.query(
        `SELECT s.id AS submission_id, s.author_id, p.anon_name AS author_anon_name,
                s.structured_body, s.canonical_sha256, r.idx AS round_idx
           FROM submissions s
           JOIN participants p ON p.id = s.author_id
           JOIN rounds r ON r.id = s.round_id
          WHERE s.round_id = $1::uuid AND NOT s.legacy_duplicate`,
        [round.id]
      );
      const fatalFlaws = extractFatalFlaws(subsRes.rows);
      for (let i = 0; i < fatalFlaws.length; i++) {
        const flaw = fatalFlaws[i];
        await this._upsertArtifact(client, {
          roomId: input.room_id,
          roundId: round.id,
          authorId: flaw.author_id,
          artifactKind: 'counterexample',
          roundIdx: round.idx,
          revision: 1,
          title: `Round ${round.idx} Fatal Flaw Counterexample — ${flaw.author_anon_name}`,
          filename: `round-${round.idx}-counterexample-${i + 1}.md`,
          rawContent: `# Fatal Flaw Counterexample (Round ${round.idx})\n\n- Author: ${flaw.author_anon_name}\n- Submission: ${flaw.submission_id}\n- Target Submission: ${flaw.target_submission_id || 'n/a'}\n- Target Claim: ${flaw.target_claim_id || 'n/a'} ${flaw.target_claim_path || ''}\n\n## Demonstration\n\n${flaw.description}\n`,
          provenance: {
            project: roomRes.rows[0].title || 'db8-council',
            author: flaw.author_anon_name,
            source: `db8://room/${input.room_id}/round/${round.idx}/counterexample/${flaw.submission_id}/${i + 1}`
          },
          confidentialUntilPublished: false,
          idempotencyKey: `artifact:counterexample:${round.id}:${flaw.submission_id}:${i}`
        });
      }

      await this._appendEvent(client, {
        roomId: input.room_id,
        roundId: round.id,
        eventType: 'round_published',
        actorId,
        idempotencyKey: input.idempotency_key || `publish:${round.id}`,
        payload: {
          round_idx: round.idx,
          reason,
          published_count: subsRes.rows.length,
          missing_participants: missing,
          fatal_flaw_count: fatalFlaws.length
        }
      });

      return {
        already_published: false,
        room_id: input.room_id,
        round_id: round.id,
        round_idx: round.idx,
        phase: 'published',
        reason,
        published_at_unix: nowUnix,
        continue_vote_close_unix: continueClose,
        published_count: subsRes.rows.length,
        missing_participants: missing,
        fatal_flaws: fatalFlaws
      };
    });
  }

  /**
   * Open the next substantive round in a council, enforcing continuation votes
   * and the round budget (default 3 rounds unless James authorizes an extension).
   */
  async advanceRound(input, requester) {
    const pool = this._requirePool();
    const actorId = requester?.participant_id || input.actor_id || null;
    const nowUnix = nowUnixSec(this.now);

    return inTransaction(pool, async (client) => {
      const roomRes = await client.query(
        'SELECT id, title, config FROM rooms WHERE id = $1::uuid FOR UPDATE',
        [input.room_id]
      );
      const room = roomRes.rows[0];
      if (!room) throw httpError(404, 'room_not_found', `Room ${input.room_id} not found`);

      let actor = null;
      if (actorId) {
        actor = await this._assertRole(client, input.room_id, actorId, [
          'judge',
          'moderator',
          'host'
        ]);
      } else if (room.config?.require_auth) {
        throw httpError(401, 'authentication_required', 'Authentication required to advance round');
      }

      const roundRes = input.round_id
        ? await client.query(
            'SELECT * FROM rounds WHERE id = $1::uuid AND room_id = $2::uuid FOR UPDATE',
            [input.round_id, input.room_id]
          )
        : await client.query(
            'SELECT * FROM rounds WHERE room_id = $1::uuid ORDER BY idx DESC LIMIT 1 FOR UPDATE',
            [input.room_id]
          );
      const round = roundRes.rows[0];
      if (!round) throw httpError(404, 'round_not_found', 'No round found');

      // Check if next round already exists (idempotent retry!)
      const existingNext = await client.query(
        'SELECT * FROM rounds WHERE room_id = $1::uuid AND idx = $2::int',
        [input.room_id, round.idx + 1]
      );
      if (existingNext.rows[0]) {
        const nxt = existingNext.rows[0];
        return {
          already_advanced: true,
          room_id: input.room_id,
          round_id: nxt.id,
          idx: nxt.idx,
          phase: nxt.phase,
          round_kind: nxt.round_kind,
          submit_deadline_unix: Number(nxt.submit_deadline_unix)
        };
      }

      if (round.phase !== 'published') {
        throw httpError(
          409,
          'invalid_transition',
          `Cannot advance from phase "${round.phase}"; round must be published first.`
        );
      }

      // Compute effective round budget including judge-authorized extensions
      const baseMax = Number(room.config?.max_rounds || 3);
      const extRes = await client.query(
        `SELECT COALESCE(SUM(extra_rounds), 0)::int AS extra
           FROM council_decisions
          WHERE room_id = $1::uuid AND decision_kind = 'budget_extension'`,
        [input.room_id]
      );
      const effectiveMax = baseMax + Number(extRes.rows[0]?.extra || 0);
      const nextIdx = round.idx + 1;
      if (nextIdx >= effectiveMax) {
        throw httpError(
          409,
          'round_budget_exhausted',
          `Round budget exhausted (${nextIdx}/${effectiveMax} substantive rounds completed). Presiding judge authorization (budget_extension) is required to open another round.`,
          { completed_rounds: nextIdx, effective_max_rounds: effectiveMax }
        );
      }

      // Check continuation votes unless caller is judge explicitly overriding
      const tallyRes = await client.query(
        `SELECT COALESCE(SUM(CASE WHEN (ballot->>'choice') = 'continue' THEN 1 ELSE 0 END), 0)::int AS yes,
                COALESCE(SUM(CASE WHEN (ballot->>'choice') = 'end' THEN 1 ELSE 0 END), 0)::int AS no
           FROM votes
          WHERE round_id = $1::uuid AND kind = 'continue'`,
        [round.id]
      );
      const yes = Number(tallyRes.rows[0]?.yes || 0);
      const no = Number(tallyRes.rows[0]?.no || 0);

      if (actor?.role !== 'judge' && yes <= no) {
        throw httpError(
          409,
          'continue_vote_required',
          `Cannot open round ${nextIdx}: continue votes (${yes}) must outnumber end votes (${no}).`,
          { yes, no }
        );
      }

      const submitMin = Number(input.submit_minutes || room.config?.submit_minutes || 30);
      const deadline = nowUnix + submitMin * 60;
      const defaultKind =
        nextIdx === 1 ? 'cross_examination' : nextIdx === 2 ? 'synthesis' : 'cross_examination';
      const nextKind = input.next_round_kind || defaultKind;

      const ins = await client.query(
        `INSERT INTO rounds (room_id, idx, phase, submit_deadline_unix, round_kind)
         VALUES ($1::uuid, $2::int, 'submit', $3::bigint, $4::text)
         ON CONFLICT (room_id, idx) DO NOTHING
         RETURNING *`,
        [input.room_id, nextIdx, deadline, nextKind]
      );
      const nxt =
        ins.rows[0] ||
        (
          await client.query('SELECT * FROM rounds WHERE room_id = $1::uuid AND idx = $2::int', [
            input.room_id,
            nextIdx
          ])
        ).rows[0];

      await this._appendEvent(client, {
        roomId: input.room_id,
        roundId: nxt.id,
        eventType: 'round_opened',
        actorId,
        idempotencyKey: input.idempotency_key || `advance:${input.room_id}:${nextIdx}`,
        payload: {
          from_round_idx: round.idx,
          to_round_idx: nextIdx,
          round_kind: nextKind,
          submit_deadline_unix: deadline,
          continue_tally: { yes, no }
        }
      });

      return {
        already_advanced: false,
        room_id: input.room_id,
        round_id: nxt.id,
        idx: nxt.idx,
        phase: nxt.phase,
        round_kind: nxt.round_kind,
        submit_deadline_unix: Number(nxt.submit_deadline_unix)
      };
    });
  }

  /**
   * Record a synthesis candidate incorporating surviving arguments while preserving
   * rejected alternatives, minority opinions, unresolved disagreements, evidence, and provenance.
   */
  async submitSynthesis(input, requester) {
    const pool = this._requirePool();
    return inTransaction(pool, async (client) => {
      const roomRes = await client.query(
        'SELECT id, title, config FROM rooms WHERE id = $1::uuid',
        [input.room_id]
      );
      if (!roomRes.rows[0])
        throw httpError(404, 'room_not_found', `Room ${input.room_id} not found`);
      if (roomRes.rows[0].config?.require_auth && !requester) {
        throw httpError(401, 'authentication_required', 'Authentication required');
      }
      const author = await this._assertRole(client, input.room_id, input.author_id, [
        'judge',
        'moderator',
        'host'
      ]);

      const existing = await client.query(
        'SELECT * FROM council_syntheses WHERE room_id = $1::uuid AND client_nonce = $2::text',
        [input.room_id, input.client_nonce]
      );
      if (existing.rows[0]) {
        return {
          already_recorded: true,
          synthesis_id: existing.rows[0].id,
          revision: existing.rows[0].revision,
          content_sha256: existing.rows[0].content_sha256
        };
      }

      const revRes = await client.query(
        'SELECT COALESCE(MAX(revision), 0)::int AS rev FROM council_syntheses WHERE room_id = $1::uuid',
        [input.room_id]
      );
      const revision = Number(revRes.rows[0].rev) + 1;
      const canonPayload = canonicalizer({
        room_id: input.room_id,
        round_id: input.round_id,
        author_id: input.author_id,
        revision,
        candidate_design: input.candidate_design,
        surviving_arguments: input.surviving_arguments,
        rejected_alternatives: input.rejected_alternatives,
        minority_opinions: input.minority_opinions,
        unresolved_disagreements: input.unresolved_disagreements,
        supporting_evidence: input.supporting_evidence,
        provenance: input.provenance
      });
      const contentSha256 = sha256Hex(canonPayload);

      const ins = await client.query(
        `INSERT INTO council_syntheses (
           room_id, round_id, author_id, revision, candidate_design,
           surviving_arguments, rejected_alternatives, minority_opinions,
           unresolved_disagreements, supporting_evidence, provenance,
           content_sha256, client_nonce
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::int, $5::text,
           $6::jsonb, $7::jsonb, $8::jsonb,
           $9::jsonb, $10::jsonb, $11::jsonb,
           $12::text, $13::text
         )
         RETURNING id, revision, content_sha256, created_at`,
        [
          input.room_id,
          input.round_id,
          input.author_id,
          revision,
          input.candidate_design,
          JSON.stringify(input.surviving_arguments),
          JSON.stringify(input.rejected_alternatives),
          JSON.stringify(input.minority_opinions),
          JSON.stringify(input.unresolved_disagreements),
          JSON.stringify(input.supporting_evidence),
          JSON.stringify(input.provenance),
          contentSha256,
          input.client_nonce
        ]
      );

      const roundRes = await client.query('SELECT idx FROM rounds WHERE id = $1::uuid', [
        input.round_id
      ]);
      const roundIdx = Number(roundRes.rows[0]?.idx || 0);

      const md = [
        `# Synthesis Candidate v${revision}`,
        '',
        `- Room: \`${input.room_id}\``,
        `- Round: ${roundIdx}`,
        `- Author: ${author.anon_name}`,
        `- Content SHA-256: \`${contentSha256}\``,
        '',
        '## Candidate Design',
        '',
        input.candidate_design,
        '',
        '## Surviving Arguments',
        ...input.surviving_arguments.map((x) => `- ${x}`),
        '',
        '## Rejected Alternatives',
        ...(input.rejected_alternatives.length
          ? input.rejected_alternatives.map((x) => `- ${x}`)
          : ['- None recorded']),
        '',
        '## Minority Opinions',
        ...(input.minority_opinions.length
          ? input.minority_opinions.map((x) => `- ${x}`)
          : ['- None recorded']),
        '',
        '## Unresolved Disagreements',
        ...(input.unresolved_disagreements.length
          ? input.unresolved_disagreements.map((x) => `- ${x}`)
          : ['- None recorded']),
        '',
        '## Supporting Evidence',
        ...(input.supporting_evidence.length
          ? input.supporting_evidence.map((x) => `- ${x}`)
          : ['- None recorded']),
        '',
        '## Provenance',
        '```json',
        JSON.stringify(input.provenance, null, 2),
        '```',
        ''
      ].join('\n');

      const artifact = await this._upsertArtifact(client, {
        roomId: input.room_id,
        roundId: input.round_id,
        authorId: input.author_id,
        artifactKind: 'synthesis_intermediate',
        roundIdx,
        revision,
        title: `Synthesis Candidate v${revision} — ${roomRes.rows[0].title || input.room_id}`,
        filename: `synthesis-v${revision}.md`,
        rawContent: md,
        provenance: {
          project: roomRes.rows[0].title || 'db8-council',
          author: author.anon_name,
          source: `db8://room/${input.room_id}/synthesis/v/${revision}/sha256/${contentSha256}`
        },
        confidentialUntilPublished: false,
        idempotencyKey: `artifact:synthesis:${ins.rows[0].id}`
      });

      await this._appendEvent(client, {
        roomId: input.room_id,
        roundId: input.round_id,
        eventType: 'synthesis_submitted',
        actorId: input.author_id,
        idempotencyKey: `synthesis:${ins.rows[0].id}`,
        payload: {
          synthesis_id: ins.rows[0].id,
          revision,
          content_sha256: contentSha256,
          artifact_id: artifact.id
        }
      });

      return {
        already_recorded: false,
        synthesis_id: ins.rows[0].id,
        revision,
        content_sha256: contentSha256,
        artifact_id: artifact.id
      };
    });
  }

  /**
   * Record a presiding-judge decision (ruling, budget extension, escalation resolution,
   * or final adoption). Strictly restricted to role === 'judge'.
   */
  async recordDecision(input, requester) {
    const pool = this._requirePool();
    return inTransaction(pool, async (client) => {
      const roomRes = await client.query(
        'SELECT id, title, config FROM rooms WHERE id = $1::uuid FOR UPDATE',
        [input.room_id]
      );
      if (!roomRes.rows[0])
        throw httpError(404, 'room_not_found', `Room ${input.room_id} not found`);
      if (roomRes.rows[0].config?.require_auth && !requester) {
        throw httpError(
          401,
          'authentication_required',
          'Authentication required for judge decisions'
        );
      }

      // Strictly enforce sole final authority: ONLY role === 'judge' may decide!
      const judge = await this._assertRole(
        client,
        input.room_id,
        input.judge_id,
        ['judge'],
        'judge_authority_required'
      );

      const existing = await client.query(
        'SELECT * FROM council_decisions WHERE room_id = $1::uuid AND client_nonce = $2::text',
        [input.room_id, input.client_nonce]
      );
      if (existing.rows[0]) {
        return {
          already_recorded: true,
          decision_id: existing.rows[0].id,
          decision_kind: existing.rows[0].decision_kind,
          content_sha256: existing.rows[0].content_sha256
        };
      }

      if (input.decision_kind === 'budget_extension' && input.extra_rounds < 1) {
        throw httpError(
          400,
          'invalid_budget_extension',
          'budget_extension decision requires extra_rounds >= 1'
        );
      }

      const roundRes = input.round_id
        ? await client.query(
            'SELECT id, idx FROM rounds WHERE id = $1::uuid AND room_id = $2::uuid',
            [input.round_id, input.room_id]
          )
        : await client.query(
            'SELECT id, idx FROM rounds WHERE room_id = $1::uuid ORDER BY idx DESC LIMIT 1',
            [input.room_id]
          );
      const round = roundRes.rows[0];

      const canon = canonicalizer({
        room_id: input.room_id,
        round_id: round?.id || null,
        judge_id: input.judge_id,
        decision_kind: input.decision_kind,
        summary: input.summary,
        ruling: input.ruling,
        extra_rounds: input.extra_rounds,
        rejected_alternatives: input.rejected_alternatives,
        minority_opinions: input.minority_opinions,
        unresolved_disagreements: input.unresolved_disagreements,
        provenance: input.provenance
      });
      const contentSha256 = sha256Hex(canon);

      const ins = await client.query(
        `INSERT INTO council_decisions (
           room_id, round_id, judge_id, decision_kind, summary, ruling, extra_rounds,
           rejected_alternatives, minority_opinions, unresolved_disagreements,
           provenance, content_sha256, client_nonce
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::text, $7::int,
           $8::jsonb, $9::jsonb, $10::jsonb,
           $11::jsonb, $12::text, $13::text
         )
         RETURNING id, decision_kind, content_sha256, created_at`,
        [
          input.room_id,
          round?.id || null,
          input.judge_id,
          input.decision_kind,
          input.summary,
          input.ruling,
          input.extra_rounds,
          JSON.stringify(input.rejected_alternatives),
          JSON.stringify(input.minority_opinions),
          JSON.stringify(input.unresolved_disagreements),
          JSON.stringify(input.provenance),
          contentSha256,
          input.client_nonce
        ]
      );

      if (input.decision_kind === 'final_adoption') {
        if (round) {
          await client.query("UPDATE rounds SET phase = 'final' WHERE id = $1::uuid", [round.id]);
        }
        await client.query("UPDATE rooms SET status = 'closed' WHERE id = $1::uuid", [
          input.room_id
        ]);
      }

      const md = [
        `# Judge Decision (${input.decision_kind}) — ${input.summary}`,
        '',
        `- Decision ID: \`${ins.rows[0].id}\``,
        `- Presiding Judge: ${judge.display_name || judge.anon_name}`,
        `- Content SHA-256: \`${contentSha256}\``,
        '',
        '## Ruling',
        '',
        input.ruling,
        '',
        '## Rejected Alternatives',
        ...(input.rejected_alternatives.length
          ? input.rejected_alternatives.map((x) => `- ${x}`)
          : ['- None']),
        '',
        '## Minority Opinions',
        ...(input.minority_opinions.length
          ? input.minority_opinions.map((x) => `- ${x}`)
          : ['- None']),
        '',
        '## Unresolved Disagreements',
        ...(input.unresolved_disagreements.length
          ? input.unresolved_disagreements.map((x) => `- ${x}`)
          : ['- None']),
        ''
      ].join('\n');

      const artifactKind =
        input.decision_kind === 'final_adoption' ? 'final_design' : 'decision_record';
      const artifact = await this._upsertArtifact(client, {
        roomId: input.room_id,
        roundId: round?.id || null,
        authorId: input.judge_id,
        artifactKind,
        roundIdx: Number(round?.idx || 0),
        revision: 1,
        title: `Decision (${input.decision_kind}): ${input.summary}`,
        filename: `decision-${input.decision_kind}-${ins.rows[0].id.slice(0, 8)}.md`,
        rawContent: md,
        provenance: {
          project: roomRes.rows[0].title || 'db8-council',
          author: judge.display_name || judge.anon_name,
          source: `db8://room/${input.room_id}/decision/${ins.rows[0].id}/sha256/${contentSha256}`
        },
        confidentialUntilPublished: false,
        idempotencyKey: `artifact:decision:${ins.rows[0].id}`
      });

      await this._appendEvent(client, {
        roomId: input.room_id,
        roundId: round?.id || null,
        eventType: 'judge_decision_recorded',
        actorId: input.judge_id,
        idempotencyKey: `decision:${ins.rows[0].id}`,
        payload: {
          decision_id: ins.rows[0].id,
          decision_kind: input.decision_kind,
          extra_rounds: input.extra_rounds,
          artifact_id: artifact.id
        }
      });

      return {
        already_recorded: false,
        decision_id: ins.rows[0].id,
        decision_kind: input.decision_kind,
        content_sha256: contentSha256,
        artifact_id: artifact.id
      };
    });
  }

  /**
   * Update participant Rex binding or liveness/connection status.
   */
  async bindOrUpdateParticipant(input, requester) {
    const pool = this._requirePool();
    return inTransaction(pool, async (client) => {
      const roomRes = await client.query('SELECT id, config FROM rooms WHERE id = $1::uuid', [
        input.room_id
      ]);
      if (!roomRes.rows[0])
        throw httpError(404, 'room_not_found', `Room ${input.room_id} not found`);
      if (requester) {
        await this._assertRole(client, input.room_id, requester.participant_id, [
          'judge',
          'moderator',
          'host'
        ]);
      } else if (roomRes.rows[0].config?.require_auth) {
        throw httpError(401, 'authentication_required', 'Authentication required');
      }

      const r = await client.query(
        `UPDATE participants
            SET rex_session_id = COALESCE($3::text, rex_session_id),
                rex_window_id = COALESCE($4::text, rex_window_id),
                rex_pane_id = COALESCE($5::text, rex_pane_id),
                rex_label = COALESCE($6::text, rex_label),
                connection_status = COALESCE($7::text, connection_status),
                status_reason = COALESCE($8::text, status_reason),
                last_seen_at = now()
          WHERE id = $1::uuid AND room_id = $2::uuid
          RETURNING id, anon_name, display_name, role, rex_session_id, rex_window_id, rex_pane_id, rex_label, connection_status, status_reason, last_seen_at`,
        [
          input.participant_id,
          input.room_id,
          input.rex_session_id ?? null,
          input.rex_window_id ?? null,
          input.rex_pane_id ?? null,
          input.rex_label ?? null,
          input.connection_status ?? null,
          input.status_reason ?? null
        ]
      );
      if (!r.rows[0]) {
        throw httpError(
          404,
          'participant_not_found',
          `Participant ${input.participant_id} not found`
        );
      }

      await this._appendEvent(client, {
        roomId: input.room_id,
        eventType: 'participant_status_updated',
        actorId: requester?.participant_id || null,
        idempotencyKey: `participant-status:${input.participant_id}:${Date.now()}:${crypto.randomUUID()}`,
        payload: {
          participant_id: input.participant_id,
          connection_status: r.rows[0].connection_status,
          status_reason: r.rows[0].status_reason,
          rex_session_id: r.rows[0].rex_session_id,
          rex_pane_id: r.rows[0].rex_pane_id,
          rex_label: r.rows[0].rex_label
        }
      });

      return r.rows[0];
    });
  }

  /**
   * Record an idempotent Rex dispatch attempt.
   */
  async recordDispatch(input, requester) {
    const pool = this._requirePool();
    return inTransaction(pool, async (client) => {
      if (requester) {
        await this._assertRole(client, input.room_id, requester.participant_id, [
          'judge',
          'moderator',
          'host'
        ]);
      }
      const existing = await client.query(
        'SELECT * FROM council_dispatches WHERE room_id = $1::uuid AND idempotency_key = $2::text',
        [input.room_id, input.idempotency_key]
      );
      if (existing.rows[0]) {
        const cur = existing.rows[0];
        // Update status/attempts on retry or status transition
        const upd = await client.query(
          `UPDATE council_dispatches
              SET status = $2::text,
                  attempts = attempts + 1,
                  last_error = $3::text,
                  updated_at = now()
            WHERE id = $1::uuid
            RETURNING *`,
          [cur.id, input.status, input.last_error ?? cur.last_error]
        );
        return { duplicate: true, dispatch: upd.rows[0] };
      }

      const ins = await client.query(
        `INSERT INTO council_dispatches (
           room_id, round_id, participant_id, dispatch_kind, idempotency_key,
           rex_session_id, rex_pane_id, payload_sha256, status, attempts, last_error
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text,
           $6::text, $7::text, $8::text, $9::text, 1, $10::text
         )
         RETURNING *`,
        [
          input.room_id,
          input.round_id || null,
          input.participant_id,
          input.dispatch_kind,
          input.idempotency_key,
          input.rex_session_id || null,
          input.rex_pane_id || null,
          input.payload_sha256 || null,
          input.status,
          input.last_error || null
        ]
      );

      if (input.status === 'disconnected') {
        await client.query(
          `UPDATE participants
              SET connection_status = 'disconnected',
                  status_reason = $3::text,
                  last_seen_at = now()
            WHERE id = $1::uuid AND room_id = $2::uuid`,
          [input.participant_id, input.room_id, input.last_error || 'Rex pane unavailable']
        );
      }

      return { duplicate: false, dispatch: ins.rows[0] };
    });
  }

  /**
   * Record explicit participant acknowledgment of a dispatch / research packet / publication.
   */
  async recordAck(input) {
    const pool = this._requirePool();
    return inTransaction(pool, async (client) => {
      const part = await this._getParticipant(client, input.room_id, input.participant_id);
      if (!part) throw httpError(404, 'participant_not_found', 'Participant not found in room');

      await client.query(
        `UPDATE participants
            SET connection_status = 'active',
                status_reason = NULL,
                last_seen_at = now(),
                last_ack_at = now()
          WHERE id = $1::uuid`,
        [input.participant_id]
      );

      let dispatch = null;
      if (input.dispatch_id) {
        const u = await client.query(
          `UPDATE council_dispatches
              SET status = 'acknowledged', acknowledged_at = now(), updated_at = now()
            WHERE id = $1::uuid AND room_id = $2::uuid AND participant_id = $3::uuid
            RETURNING *`,
          [input.dispatch_id, input.room_id, input.participant_id]
        );
        dispatch = u.rows[0] || null;
      } else if (input.idempotency_key) {
        const u = await client.query(
          `UPDATE council_dispatches
              SET status = 'acknowledged', acknowledged_at = now(), updated_at = now()
            WHERE idempotency_key = $1::text AND room_id = $2::uuid AND participant_id = $3::uuid
            RETURNING *`,
          [input.idempotency_key, input.room_id, input.participant_id]
        );
        dispatch = u.rows[0] || null;
      }

      return { ok: true, participant_id: input.participant_id, dispatch };
    });
  }

  /**
   * Register an additional durable artifact (supporting evidence, minority opinion,
   * research report, round journal, etc.) for Reader archival.
   */
  async createArtifact(input, requester) {
    const pool = this._requirePool();
    return inTransaction(pool, async (client) => {
      if (requester) {
        await this._assertRole(client, input.room_id, requester.participant_id, [
          'judge',
          'moderator',
          'host',
          'debater'
        ]);
      }
      const artifact = await this._upsertArtifact(client, {
        roomId: input.room_id,
        roundId: input.round_id || null,
        authorId: input.author_id || requester?.participant_id || null,
        artifactKind: input.artifact_kind,
        roundIdx: input.round_idx,
        revision: input.revision,
        title: input.title,
        filename: input.filename,
        rawContent: input.raw_content,
        provenance: input.provenance,
        confidentialUntilPublished: input.confidential_until_published,
        idempotencyKey: input.idempotency_key
      });
      return artifact;
    });
  }

  /**
   * Persist Reader delivery/verification outcome for an artifact.
   * Refuses marking 'verified' unless reader_receipt_uuid is present and integrity_status === 'intact'.
   */
  async recordArtifactStatus(input, requester) {
    const pool = this._requirePool();
    if (input.archival_status === 'verified') {
      if (!input.reader_receipt_uuid) {
        throw httpError(
          400,
          'verification_missing_receipt',
          'Cannot mark artifact verified without reader_receipt_uuid.'
        );
      }
      if (input.integrity_status !== 'intact') {
        throw httpError(
          400,
          'verification_integrity_not_intact',
          `Cannot mark artifact verified with integrity_status="${input.integrity_status || ''}"; requires "intact".`
        );
      }
    }

    return inTransaction(pool, async (client) => {
      if (requester) {
        await this._assertRole(client, input.room_id, requester.participant_id, [
          'judge',
          'moderator',
          'host'
        ]);
      }
      const curRes = await client.query(
        'SELECT * FROM council_artifacts WHERE id = $1::uuid AND room_id = $2::uuid FOR UPDATE',
        [input.artifact_id, input.room_id]
      );
      const cur = curRes.rows[0];
      if (!cur)
        throw httpError(404, 'artifact_not_found', `Artifact ${input.artifact_id} not found`);

      // Never allow delivering a confidential artifact whose round is still in submit
      if (
        cur.confidential_until_published &&
        cur.round_id &&
        input.archival_status !== 'staged_confidential'
      ) {
        const r = await client.query('SELECT phase FROM rounds WHERE id = $1::uuid', [
          cur.round_id
        ]);
        if (r.rows[0]?.phase === 'submit') {
          throw httpError(
            403,
            'confidential_artifact_not_publishable',
            'Unpublished confidential submissions cannot be delivered to Reader inbox before round publication.'
          );
        }
      }

      // Enforce receipt UUID match when an earlier receipt UUID was already captured
      if (
        cur.reader_receipt_uuid &&
        input.reader_receipt_uuid &&
        cur.reader_receipt_uuid !== input.reader_receipt_uuid
      ) {
        await client.query(
          `UPDATE council_artifacts
              SET archival_status = 'mismatch',
                  last_error = $2::text,
                  attempt_count = attempt_count + 1,
                  updated_at = now()
            WHERE id = $1::uuid`,
          [
            cur.id,
            `receipt_uuid_mismatch: expected ${cur.reader_receipt_uuid}, got ${input.reader_receipt_uuid}`
          ]
        );
        throw httpError(
          409,
          'receipt_uuid_mismatch',
          `Receipt UUID mismatch: expected ${cur.reader_receipt_uuid}, got ${input.reader_receipt_uuid}`
        );
      }

      const upd = await client.query(
        `UPDATE council_artifacts
            SET archival_status = $2::text,
                reader_receipt_uuid = COALESCE($3::uuid, reader_receipt_uuid),
                reader_document_path = COALESCE($4::text, reader_document_path),
                integrity_status = COALESCE($5::text, integrity_status),
                verification_evidence = COALESCE($6::jsonb, verification_evidence),
                verified_at = CASE WHEN $2::text = 'verified' THEN now() ELSE verified_at END,
                last_error = $7::text,
                attempt_count = attempt_count + 1,
                updated_at = now()
          WHERE id = $1::uuid
          RETURNING id, artifact_kind, title, filename, content_sha256, reader_request_id,
                    reader_receipt_uuid, reader_document_path, archival_status, integrity_status,
                    verified_at, attempt_count, last_error`,
        [
          cur.id,
          input.archival_status,
          input.reader_receipt_uuid ?? null,
          input.reader_document_path ?? null,
          input.integrity_status ?? null,
          input.verification_evidence ? JSON.stringify(input.verification_evidence) : null,
          input.last_error ?? null
        ]
      );

      return upd.rows[0];
    });
  }

  /**
   * Fetch non-confidential (or published) artifacts with raw_content for Reader sync.
   * Confidential artifacts in 'submit' rounds are strictly omitted!
   */
  async listArtifactsForSync({ roomId, includeVerified = false, requester }) {
    const pool = this._requirePool();
    if (requester) {
      const partRes = await queryOrUnavailable(
        pool,
        'SELECT role FROM participants WHERE id = $1::uuid AND room_id = $2::uuid',
        [requester.participant_id, roomId],
        { wrote: false }
      );
      const role = partRes.rows[0]?.role;
      if (!['judge', 'moderator', 'host'].includes(role)) {
        throw httpError(
          403,
          'unauthorized_role',
          'Only judge, moderator, or host may inspect sync artifacts'
        );
      }
    }

    const r = await queryOrUnavailable(
      pool,
      `SELECT a.id, a.room_id, a.round_id, a.author_id, a.artifact_kind, a.round_idx, a.revision,
              a.title, a.filename, a.content_sha256, a.byte_length, a.raw_content, a.provenance,
              a.confidential_until_published, a.reader_request_id, a.reader_receipt_uuid,
              a.reader_document_path, a.archival_status, a.integrity_status,
              a.verification_evidence, a.verified_at, a.attempt_count, a.last_error
         FROM council_artifacts a
         LEFT JOIN rounds rd ON rd.id = a.round_id
        WHERE a.room_id = $1::uuid
          AND (NOT a.confidential_until_published OR rd.phase IN ('published','final'))
          AND ($2::boolean OR a.archival_status <> 'verified')
        ORDER BY a.created_at ASC`,
      [roomId, Boolean(includeVerified)],
      { wrote: false }
    );
    return r.rows;
  }

  /**
   * Complete machine-readable state snapshot of a council room from Postgres.
   * Strictly enforces submission confidentiality for unpublished rounds.
   */
  async getCouncilState({ roomId, requester = null }) {
    const pool = this._requirePool();

    const roomRes = await queryOrUnavailable(
      pool,
      'SELECT id, title, status, config, created_at FROM rooms WHERE id = $1::uuid',
      [roomId],
      { wrote: false }
    );
    const room = roomRes.rows[0];
    if (!room) throw httpError(404, 'room_not_found', `Room ${roomId} not found`);

    const [
      packetRes,
      participantsRes,
      roundsRes,
      submissionsRes,
      votesRes,
      verdictsRes,
      synthesesRes,
      decisionsRes,
      dispatchesRes,
      artifactsRes,
      eventsRes
    ] = await Promise.all([
      queryOrUnavailable(pool, 'SELECT * FROM council_packets WHERE room_id = $1::uuid', [roomId], {
        wrote: false
      }),
      queryOrUnavailable(
        pool,
        `SELECT id, anon_name, display_name, role, rex_session_id, rex_window_id, rex_pane_id,
                rex_label, connection_status, status_reason, last_seen_at, last_ack_at
           FROM participants
          WHERE room_id = $1::uuid
          ORDER BY role ASC, anon_name ASC`,
        [roomId],
        { wrote: false }
      ),
      queryOrUnavailable(
        pool,
        `SELECT id, idx, phase, round_kind, submit_deadline_unix, published_at_unix,
                continue_vote_close_unix, missing_participants
           FROM rounds
          WHERE room_id = $1::uuid
          ORDER BY idx ASC`,
        [roomId],
        { wrote: false }
      ),
      queryOrUnavailable(
        pool,
        `SELECT s.id AS submission_id, s.round_id, r.idx AS round_idx, r.phase,
                s.author_id, p.anon_name AS author_anon_name, s.submission_kind,
                s.content, s.claims, s.citations, s.structured_body,
                s.canonical_sha256, s.version, s.submitted_at
           FROM submissions s
           JOIN rounds r ON r.id = s.round_id
           JOIN participants p ON p.id = s.author_id
          WHERE r.room_id = $1::uuid AND NOT s.legacy_duplicate
          ORDER BY r.idx ASC, s.submitted_at ASC, s.id ASC`,
        [roomId],
        { wrote: false }
      ),
      queryOrUnavailable(
        pool,
        `SELECT v.round_id, v.voter_id, p.anon_name, v.kind, v.ballot, v.created_at
           FROM votes v
           JOIN rounds r ON r.id = v.round_id
           JOIN participants p ON p.id = v.voter_id
          WHERE r.room_id = $1::uuid`,
        [roomId],
        { wrote: false }
      ),
      queryOrUnavailable(
        pool,
        `SELECT v.id, v.round_id, v.submission_id, v.reporter_id, v.claim_id, v.claim_path,
                v.verdict, v.rationale, v.created_at
           FROM verification_verdicts v
           JOIN rounds r ON r.id = v.round_id
          WHERE r.room_id = $1::uuid
          ORDER BY v.created_at ASC`,
        [roomId],
        { wrote: false }
      ),
      queryOrUnavailable(
        pool,
        `SELECT id, round_id, author_id, revision, candidate_design, surviving_arguments,
                rejected_alternatives, minority_opinions, unresolved_disagreements,
                supporting_evidence, provenance, content_sha256, created_at
           FROM council_syntheses
          WHERE room_id = $1::uuid
          ORDER BY revision ASC`,
        [roomId],
        { wrote: false }
      ),
      queryOrUnavailable(
        pool,
        `SELECT id, round_id, judge_id, decision_kind, summary, ruling, extra_rounds,
                rejected_alternatives, minority_opinions, unresolved_disagreements,
                provenance, content_sha256, created_at
           FROM council_decisions
          WHERE room_id = $1::uuid
          ORDER BY created_at ASC`,
        [roomId],
        { wrote: false }
      ),
      queryOrUnavailable(
        pool,
        `SELECT id, round_id, participant_id, dispatch_kind, idempotency_key,
                rex_session_id, rex_pane_id, payload_sha256, status, attempts,
                last_error, acknowledged_at, updated_at
           FROM council_dispatches
          WHERE room_id = $1::uuid
          ORDER BY created_at ASC`,
        [roomId],
        { wrote: false }
      ),
      queryOrUnavailable(
        pool,
        `SELECT id, round_id, author_id, artifact_kind, round_idx, revision, title, filename,
                content_sha256, byte_length, confidential_until_published, reader_request_id,
                reader_receipt_uuid, reader_document_path, archival_status, integrity_status,
                verified_at, attempt_count, last_error
           FROM council_artifacts
          WHERE room_id = $1::uuid
          ORDER BY created_at ASC`,
        [roomId],
        { wrote: false }
      ),
      queryOrUnavailable(
        pool,
        'SELECT COALESCE(MAX(seq), 0)::bigint AS last_seq, COUNT(*)::int AS event_count FROM council_events WHERE room_id = $1::uuid',
        [roomId],
        { wrote: false }
      )
    ]);

    const packet = packetRes.rows[0]
      ? {
          frozen: true,
          research_question: packetRes.rows[0].research_question,
          content_sha256: packetRes.rows[0].content_sha256,
          source_revisions: packetRes.rows[0].source_revisions,
          frozen_at: packetRes.rows[0].frozen_at,
          byte_length: Buffer.byteLength(packetRes.rows[0].packet_text, 'utf8')
        }
      : { frozen: false };

    const rounds = roundsRes.rows.map((r) => ({
      round_id: r.id,
      idx: r.idx,
      phase: r.phase,
      round_kind: r.round_kind,
      submit_deadline_unix: Number(r.submit_deadline_unix || 0),
      published_at_unix: r.published_at_unix ? Number(r.published_at_unix) : null,
      continue_vote_close_unix: r.continue_vote_close_unix
        ? Number(r.continue_vote_close_unix)
        : null,
      missing_participants: r.missing_participants || []
    }));
    const currentRound = rounds.at(-1) || null;

    // Separate published submissions (full verbatim) from unpublished receipts (metadata only!)
    const publishedSubmissions = [];
    const currentRoundReceipts = new Map();
    for (const s of submissionsRes.rows) {
      if (currentRound && s.round_id === currentRound.round_id) {
        currentRoundReceipts.set(s.author_id, {
          submitted: true,
          submission_id: s.submission_id,
          version: s.version,
          canonical_sha256: s.canonical_sha256,
          submitted_at: s.submitted_at
        });
      }
      if (s.phase === 'published' || s.phase === 'final') {
        publishedSubmissions.push({
          submission_id: s.submission_id,
          round_id: s.round_id,
          round_idx: s.round_idx,
          author_id: s.author_id,
          author_anon_name: s.author_anon_name,
          submission_kind: s.submission_kind,
          content: s.content,
          claims: s.claims,
          citations: s.citations,
          structured_body: s.structured_body,
          canonical_sha256: s.canonical_sha256,
          version: s.version,
          submitted_at: s.submitted_at
        });
      }
    }

    const currentVotes = currentRound
      ? votesRes.rows.filter((v) => v.round_id === currentRound.round_id)
      : [];
    const continueTally = {
      yes: currentVotes.filter((v) => v.ballot?.choice === 'continue').length,
      no: currentVotes.filter((v) => v.ballot?.choice === 'end').length
    };
    const votedSet = new Set(currentVotes.map((v) => v.voter_id));

    const participants = participantsRes.rows.map((p) => {
      const receipt = currentRoundReceipts.get(p.id);
      return {
        participant_id: p.id,
        anon_name: p.anon_name,
        display_name: p.display_name,
        role: p.role,
        rex_session_id: p.rex_session_id,
        rex_window_id: p.rex_window_id,
        rex_pane_id: p.rex_pane_id,
        rex_label: p.rex_label,
        connection_status: p.connection_status,
        status_reason: p.status_reason,
        last_seen_at: p.last_seen_at,
        last_ack_at: p.last_ack_at,
        current_round_submitted: Boolean(receipt?.submitted),
        current_round_version: receipt?.version || 0,
        current_round_voted: votedSet.has(p.id)
      };
    });

    const baseMaxRounds = Number(room.config?.max_rounds || 3);
    const extraRounds = decisionsRes.rows
      .filter((d) => d.decision_kind === 'budget_extension')
      .reduce((acc, d) => acc + Number(d.extra_rounds || 0), 0);
    const effectiveMaxRounds = baseMaxRounds + extraRounds;

    const fatalFlaws = extractFatalFlaws(publishedSubmissions);
    const immediateAdoptionDemands = publishedSubmissions
      .filter((s) => s.structured_body?.demands_immediate_adoption === true)
      .map((s) => ({
        submission_id: s.submission_id,
        round_idx: s.round_idx,
        author_id: s.author_id,
        author_anon_name: s.author_anon_name
      }));

    // Filter confidential artifacts for non-author callers if still staged
    const artifacts = artifactsRes.rows.map((a) => ({
      artifact_id: a.id,
      round_id: a.round_id,
      artifact_kind: a.artifact_kind,
      round_idx: a.round_idx,
      revision: a.revision,
      title: a.title,
      filename: a.filename,
      content_sha256: a.content_sha256,
      byte_length: a.byte_length,
      confidential_until_published: a.confidential_until_published,
      reader_request_id: a.reader_request_id,
      reader_receipt_uuid: a.reader_receipt_uuid,
      reader_document_path: a.reader_document_path,
      archival_status: a.archival_status,
      integrity_status: a.integrity_status,
      verified_at: a.verified_at,
      attempt_count: a.attempt_count,
      last_error: a.last_error
    }));

    return {
      ok: true,
      room_id: room.id,
      topic: room.title,
      status: room.status,
      config: room.config || {},
      requester_role: requester?.role || null,
      event_seq: Number(eventsRes.rows[0]?.last_seq || 0),
      event_count: Number(eventsRes.rows[0]?.event_count || 0),
      packet,
      budget: {
        base_max_rounds: baseMaxRounds,
        extra_rounds_authorized: extraRounds,
        effective_max_rounds: effectiveMaxRounds,
        current_round_idx: currentRound ? currentRound.idx : 0,
        rounds_exhausted: Boolean(
          currentRound &&
            currentRound.phase !== 'submit' &&
            currentRound.idx + 1 >= effectiveMaxRounds
        )
      },
      current_round: currentRound
        ? {
            ...currentRound,
            continue_tally: continueTally
          }
        : null,
      rounds,
      participants,
      published_transcript: publishedSubmissions,
      verifications: verdictsRes.rows,
      fatal_flaws: fatalFlaws,
      immediate_adoption_demands: immediateAdoptionDemands,
      syntheses: synthesesRes.rows,
      decisions: decisionsRes.rows,
      dispatches: dispatchesRes.rows,
      artifacts
    };
  }

  /**
   * Deterministic next-permitted-action planner for the local LLM moderator.
   * Pure projection over durable Postgres state — safe across crashes and context loss.
   */
  async getNextActions({ roomId, requester = null }) {
    const state = await this.getCouncilState({ roomId, requester });
    const nowUnix = nowUnixSec(this.now);
    const debaters = state.participants.filter((p) => p.role === 'debater');
    const current = state.current_round;
    const permitted = [];
    const escalationReasons = [];
    const blockedParticipants = debaters
      .filter((p) => p.connection_status === 'disconnected' || p.connection_status === 'blocked')
      .map((p) => ({
        participant_id: p.participant_id,
        anon_name: p.anon_name,
        connection_status: p.connection_status,
        status_reason: p.status_reason
      }));

    // 1. Check for unverified non-confidential artifacts (always eligible to archive/verify)
    const actionableArtifacts = state.artifacts.filter(
      (a) =>
        a.archival_status === 'pending' ||
        a.archival_status === 'failed' ||
        a.archival_status === 'uploaded_unverified' ||
        a.archival_status === 'mismatch'
    );
    for (const art of actionableArtifacts) {
      permitted.push({
        action: 'archive_artifact',
        priority: 1,
        idempotency_key: `archive:${art.artifact_id}`,
        artifact_id: art.artifact_id,
        artifact_kind: art.artifact_kind,
        archival_status: art.archival_status,
        reader_request_id: art.reader_request_id,
        cli_command: `node bin/db8.js council archive sync --room ${roomId} --json`,
        description: `Deliver and verify artifact "${art.title}" (${art.archival_status}) in Reader inbox.`
      });
    }

    const finalAdoption = state.decisions.find((d) => d.decision_kind === 'final_adoption');
    if (finalAdoption) {
      if (actionableArtifacts.length === 0) {
        return {
          ok: true,
          room_id: roomId,
          event_seq: state.event_seq,
          phase: 'complete',
          escalation_required: false,
          escalation_reasons: [],
          blocked_participants: blockedParticipants,
          permitted_actions: [
            {
              action: 'complete',
              priority: 0,
              idempotency_key: `complete:${roomId}`,
              description:
                'Council concluded with final judge adoption and all artifacts verified in Reader.'
            }
          ]
        };
      }
      return {
        ok: true,
        room_id: roomId,
        event_seq: state.event_seq,
        phase: 'archiving_final',
        escalation_required: false,
        escalation_reasons: [],
        blocked_participants: blockedParticipants,
        permitted_actions: permitted
      };
    }

    // 2. Preparation: freeze common research packet first
    if (!state.packet.frozen) {
      permitted.unshift({
        action: 'freeze_packet',
        priority: 0,
        idempotency_key: `packet_frozen:${roomId}`,
        endpoint: 'POST /rpc/council.packet.freeze',
        cli_command: `node bin/db8.js council packet freeze --room ${roomId} --file <packet.md> --question "<question>" --json`,
        description: 'Freeze the common research packet before accepting submissions.'
      });
      return {
        ok: true,
        room_id: roomId,
        event_seq: state.event_seq,
        phase: 'preparation',
        escalation_required: false,
        escalation_reasons: [],
        blocked_participants: blockedParticipants,
        permitted_actions: permitted
      };
    }

    // 3. Check escalations: fatal flaws, majority adoption demands, or round budget exhausted
    const latestResolutionAt = state.decisions
      .filter((d) => d.decision_kind === 'escalation_resolution' || d.decision_kind === 'ruling')
      .map((d) => new Date(d.created_at).getTime())
      .reduce((a, b) => Math.max(a, b), 0);

    const unresolvedFatalFlaws = state.fatal_flaws.filter((f) => {
      const sub = state.published_transcript.find((s) => s.submission_id === f.submission_id);
      const subTime = sub?.submitted_at ? new Date(sub.submitted_at).getTime() : 1;
      return subTime > latestResolutionAt;
    });
    if (unresolvedFatalFlaws.length > 0) {
      escalationReasons.push('fatal_flaw_demonstrated');
    }

    const majorityDemandCount = new Set(
      state.immediate_adoption_demands
        .filter((d) => !current || d.round_idx === current.idx)
        .map((d) => d.author_id)
    ).size;
    if (debaters.length > 0 && majorityDemandCount > debaters.length / 2) {
      escalationReasons.push('majority_demands_immediate_adoption_judge_required');
    }

    if (state.budget.rounds_exhausted) {
      escalationReasons.push('round_budget_exhausted');
    }

    // 4. Phase-specific transitions
    if (current && current.phase === 'submit') {
      const missingDebaters = debaters.filter((d) => !d.current_round_submitted);
      const allSubmitted = debaters.length > 0 && missingDebaters.length === 0;
      const deadlineExpired =
        current.submit_deadline_unix > 0 && nowUnix >= current.submit_deadline_unix;

      // Check if packet/round dispatch hasn't gone out yet to debaters with Rex bindings
      const dispatchKind = current.idx === 0 ? 'research_packet' : `round_${current.idx}_prompt`;
      const notDispatched = debaters.filter(
        (d) =>
          (d.rex_session_id || d.rex_pane_id) &&
          !d.current_round_submitted &&
          !state.dispatches.some(
            (entry) =>
              entry.participant_id === d.participant_id &&
              entry.dispatch_kind === dispatchKind &&
              (entry.status === 'sent' || entry.status === 'acknowledged')
          )
      );

      if (allSubmitted || deadlineExpired) {
        permitted.unshift({
          action: 'publish_round',
          priority: 0,
          idempotency_key: `publish:${current.round_id}`,
          round_id: current.round_id,
          round_idx: current.idx,
          reason: allSubmitted ? 'all_submitted' : 'deadline_expired',
          missing_participants: missingDebaters.map((m) => m.anon_name),
          endpoint: 'POST /rpc/council.publish',
          cli_command: `node bin/db8.js council publish --room ${roomId} --round ${current.round_id} --json`,
          description: allSubmitted
            ? `All ${debaters.length} researchers submitted; publish round ${current.idx} simultaneously.`
            : `Submission deadline expired; publish received submissions for round ${current.idx} and record missing participants.`
        });
      } else {
        if (notDispatched.length > 0) {
          permitted.unshift({
            action: 'dispatch_round_prompt',
            priority: 0,
            idempotency_key: `dispatch:${current.round_id}:${dispatchKind}`,
            dispatch_kind: dispatchKind,
            participants: notDispatched.map((u) => u.anon_name),
            cli_command: `node bin/db8.js council rex dispatch --room ${roomId} --kind ${dispatchKind} --json`,
            description: `Notify ${notDispatched.length} researcher(s) via Rex for round ${current.idx}.`
          });
        }
        permitted.push({
          action: 'wait_for_submissions',
          priority: 2,
          idempotency_key: `wait:${current.round_id}`,
          round_id: current.round_id,
          missing_participants: missingDebaters.map((m) => m.anon_name),
          seconds_remaining: Math.max(0, current.submit_deadline_unix - nowUnix),
          description: `Waiting for ${missingDebaters.length} submission(s) or deadline expiry.`
        });
      }
    } else if (current && current.phase === 'published') {
      const pubDispatchKind = `round_${current.idx}_published`;
      const notDispatchedPub = debaters.filter(
        (d) =>
          (d.rex_session_id || d.rex_pane_id) &&
          !state.dispatches.some(
            (entry) =>
              entry.participant_id === d.participant_id &&
              entry.dispatch_kind === pubDispatchKind &&
              (entry.status === 'sent' || entry.status === 'acknowledged')
          )
      );
      if (notDispatchedPub.length > 0) {
        permitted.push({
          action: 'dispatch_publication',
          priority: 1,
          idempotency_key: `dispatch:${current.round_id}:${pubDispatchKind}`,
          dispatch_kind: pubDispatchKind,
          participants: notDispatchedPub.map((u) => u.anon_name),
          cli_command: `node bin/db8.js council rex dispatch --room ${roomId} --kind ${pubDispatchKind} --json`,
          description: `Announce round ${current.idx} publication to researchers.`
        });
      }

      const voteWindowClosed =
        current.continue_vote_close_unix !== null && nowUnix >= current.continue_vote_close_unix;
      const allDebatersVoted = debaters.length > 0 && debaters.every((d) => d.current_round_voted);
      const { yes, no } = current.continue_tally;

      if (escalationReasons.length > 0) {
        permitted.unshift({
          action: 'escalate_to_judge',
          priority: 0,
          idempotency_key: `escalate:${current.round_id}:${escalationReasons.join('+')}`,
          reasons: escalationReasons,
          fatal_flaws: unresolvedFatalFlaws,
          description:
            'Escalate to presiding judge (James). Moderator has no architectural vote and cannot override counterexamples, extend the round budget, or adopt a design.'
        });
      }

      if (!state.budget.rounds_exhausted && (allDebatersVoted || voteWindowClosed) && yes > no) {
        permitted.push({
          action: 'advance_round',
          priority: 1,
          idempotency_key: `advance:${roomId}:${current.idx + 1}`,
          next_round_idx: current.idx + 1,
          endpoint: 'POST /rpc/council.advance',
          cli_command: `node bin/db8.js council advance --room ${roomId} --json`,
          description: `Continue vote passed (${yes} yes vs ${no} no); open round ${current.idx + 1}.`
        });
      } else if (
        state.syntheses.length === 0 &&
        (voteWindowClosed || allDebatersVoted || state.budget.rounds_exhausted)
      ) {
        permitted.push({
          action: 'synthesize_candidate',
          priority: 2,
          idempotency_key: `synthesize:${current.round_id}`,
          endpoint: 'POST /rpc/council.synthesis',
          cli_command: `node bin/db8.js council synthesis --room ${roomId} --file <synthesis.json> --json`,
          description:
            'Compile a candidate synthesis preserving surviving arguments, rejected alternatives, minority opinions, and unresolved disagreements.'
        });
      } else if (!allDebatersVoted && !voteWindowClosed) {
        permitted.push({
          action: 'wait_for_continue_votes',
          priority: 2,
          idempotency_key: `wait_votes:${current.round_id}`,
          seconds_remaining: Math.max(0, (current.continue_vote_close_unix || 0) - nowUnix),
          continue_tally: current.continue_tally,
          description: 'Waiting for researcher continuation votes or vote window expiry.'
        });
      } else {
        permitted.push({
          action: 'await_judge_adjudication',
          priority: 1,
          idempotency_key: `adjudicate:${current.round_id}`,
          description: 'Await presiding judge (James) ruling or final adoption.'
        });
      }
    }

    return {
      ok: true,
      room_id: roomId,
      event_seq: state.event_seq,
      phase: current ? `${current.round_kind}:${current.phase}` : 'unknown',
      escalation_required: escalationReasons.length > 0,
      escalation_reasons: escalationReasons,
      blocked_participants: blockedParticipants,
      permitted_actions: permitted
    };
  }
}
