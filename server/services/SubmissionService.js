import crypto from 'node:crypto';
import canonicalizer from '../canonicalizer.js';
import { sha256Hex } from '../utils.js';
import { validateTerm } from '../claims/terms.js';
import {
  DatabaseUnavailableError,
  databaseFailure,
  inTransaction,
  queryOrUnavailable
} from '../database-unavailable.js';

/**
 * SubmissionService handles the business logic for debate submissions,
 * including canonicalization, hashing, and storage (DB vs Memory).
 */
export class SubmissionService {
  constructor({
    dbRef,
    config,
    memSubmissions,
    memSubmissionIndex,
    validateAndConsumeNonceMemory,
    memRooms = new Map()
  }) {
    this.memRooms = memRooms;
    this.dbRef = dbRef;
    this.config = config;
    this.memSubmissions = memSubmissions;
    this.memSubmissionIndex = memSubmissionIndex;
    this.validateAndConsumeNonceMemory = validateAndConsumeNonceMemory;
  }

  get db() {
    return this.dbRef.pool;
  }

  async create(input, { forceDlq = false } = {}) {
    if (forceDlq && this.db) {
      await this.db.query('select dlq_push($1::jsonb)', [JSON.stringify(input)]);
      throw new Error('forced_failure_queued');
    }

    // Before the nonce is consumed, so a refused claim can be corrected and
    // retried under the same issued nonce.
    await this._enforceVocabulary(input);

    // Optional server nonce enforcement when enabled
    if (!this.db && this.config.enforceServerNonces) {
      if (!this.validateAndConsumeNonceMemory(input)) {
        throw new Error('invalid_nonce');
      }
    }

    const canon = canonicalizer({
      room_id: input.room_id,
      round_id: input.round_id,
      author_id: input.author_id,
      phase: input.phase,
      deadline_unix: input.deadline_unix,
      content: input.content,
      claims: input.claims,
      citations: input.citations,
      client_nonce: input.client_nonce
    });
    const canonical_sha256 = sha256Hex(canon);

    // Enforce deadline if provided (> 0)
    const now = Math.floor(Date.now() / 1000);
    if (input.deadline_unix && input.deadline_unix > 0 && now > input.deadline_unix) {
      throw new Error('deadline_passed');
    }

    // One submission per participant per round, as in the database (#237): a
    // resubmission replaces the stored one under the same id.
    const key = `${input.room_id}:${input.round_id}:${input.author_id}`;

    if (this.db) {
      // Use atomic RPC when enforcing server nonces; otherwise plain upsert
      const upsertSql = this.config.enforceServerNonces
        ? 'select submission_upsert_with_nonce($1::uuid,$2::uuid,$3::text,$4::jsonb,$5::jsonb,$6::text,$7::text) as id'
        : 'select submission_upsert($1::uuid,$2::uuid,$3::text,$4::jsonb,$5::jsonb,$6::text,$7::text) as id';
      let r;
      try {
        r = await this.db.query(upsertSql, [
          input.round_id,
          input.author_id,
          input.content,
          JSON.stringify(input.claims),
          JSON.stringify(input.citations),
          canonical_sha256,
          input.client_nonce
        ]);
      } catch (e) {
        const failure = databaseFailure(e);
        // An outage: nothing is kept in memory, because memory is lost on
        // restart (#257). The client retries with the same nonce.
        if (failure instanceof DatabaseUnavailableError) {
          console.error('[SubmissionService] database unavailable:', e?.message);
          throw failure;
        }
        const msg = e?.message || String(e);
        if (/invalid_nonce/i.test(msg)) throw new Error('invalid_nonce', { cause: e });
        // Rules submission_upsert enforced (#237).
        if (msg === 'nonce_superseded' || msg === 'submission_closed' || msg === 'nonce_reused') {
          throw new Error(msg, { cause: e });
        }
        throw e;
      }

      const submission_id = r.rows?.[0]?.id;
      if (!submission_id) throw new Error('submission_upsert_missing_id');
      return { submission_id, canonical_sha256 };
    }

    // Memory mode: no database is configured.
    return this._createInMemory(key, input, canonical_sha256);
  }

  // A room created with cfg.predicates declares its vocabulary; a claim whose
  // term uses a predicate outside it is refused (#244). The vocabulary is read
  // from the round's room, not from the room_id the request names.
  async _enforceVocabulary(input) {
    const predicates = await this._roomPredicates(input);
    if (!Array.isArray(predicates)) return;
    const details = [];
    for (const [index, claim] of (input.claims ?? []).entries()) {
      const result = validateTerm(claim.term, { predicates });
      for (const error of result.errors) {
        details.push({ claim_id: claim.id ?? null, claim_index: index, ...error });
      }
    }
    if (details.length > 0) {
      throw Object.assign(new Error('invalid_claim_term'), { details });
    }
  }

  async _roomPredicates(input) {
    if (this.db) {
      // A failed lookup refuses the request (#257): storing without it would
      // persist a claim nobody checked. Nothing is written yet, so the outcome
      // is never unknown.
      const r = await queryOrUnavailable(
        this.db,
        `select rm.config->'predicates' as predicates
           from rounds rd join rooms rm on rm.id = rd.room_id
          where rd.id = $1`,
        [input.round_id],
        { wrote: false }
      );
      // A round the database does not know: submission_upsert refuses it.
      return r.rows[0]?.predicates;
    }
    for (const room of this.memRooms.values()) {
      if (room?.round?.round_id === input.round_id || room?.publishedRounds?.has(input.round_id)) {
        return room.config?.predicates;
      }
    }
    return this.memRooms.get(input.room_id)?.config?.predicates;
  }

  // The memory room's own view of the round: a round it has moved past, or the
  // current one once it has left submit or its deadline has passed. Unknown
  // rooms (no memory room) cannot be judged and are left open.
  _memoryRoundClosed(roomId, roundId) {
    const room = this.memRooms.get(roomId);
    if (!room?.round) return false;
    if (room.publishedRounds?.has(roundId)) return true;
    if (room.round.round_id !== roundId) return false;
    if (room.round.phase !== 'submit') return true;
    const deadline = Number(room.round.submit_deadline_unix || 0);
    return deadline > 0 && Math.floor(Date.now() / 1000) > deadline;
  }

  _createInMemory(key, input, canonical_sha256) {
    const previous = this.memSubmissions.get(key);
    // As in the database: replaying a nonce a resubmission superseded would
    // undo the newer document, so it is refused.
    if (
      previous &&
      input.client_nonce !== previous.client_nonce &&
      previous.nonces?.has(input.client_nonce)
    ) {
      throw new Error('nonce_superseded');
    }
    // Replaying the stored nonce with the stored document changes nothing, so
    // it is answered with the same id even after the round closes, as
    // submission_upsert answers it before any closure check.
    if (
      previous &&
      previous.client_nonce === input.client_nonce &&
      previous.canonical_sha256 === canonical_sha256
    ) {
      return { submission_id: previous.id, canonical_sha256 };
    }
    // The same nonce with a different document is refused, as submission_upsert
    // refuses it (#236).
    if (previous && previous.client_nonce === input.client_nonce) {
      throw new Error('nonce_reused');
    }
    if (previous && this._memoryRoundClosed(input.room_id, input.round_id)) {
      // As submission_upsert does: once the round has closed, the document is
      // frozen, because flags and verdicts stay attached to its id.
      throw new Error('submission_closed');
    }
    const submission_id = previous?.id ?? crypto.randomUUID();
    this.memSubmissions.set(key, {
      id: submission_id,
      canonical_sha256,
      content: input.content,
      author_id: input.author_id,
      room_id: input.room_id,
      round_id: input.round_id,
      client_nonce: input.client_nonce,
      nonces: new Set(previous?.nonces).add(input.client_nonce),
      version:
        previous &&
        (previous.client_nonce !== input.client_nonce ||
          previous.canonical_sha256 !== canonical_sha256)
          ? previous.version + 1
          : (previous?.version ?? 1)
    });
    // Claims are kept so the memory path can resolve a verdict's claim_path
    // the same way the database path does.
    this.memSubmissionIndex.set(submission_id, {
      room_id: input.room_id,
      round_id: input.round_id,
      author_id: input.author_id,
      content: input.content,
      claims: input.claims,
      citations: input.citations,
      canonical_sha256,
      version: this.memSubmissions.get(key)?.version ?? 1
    });

    return { submission_id, canonical_sha256 };
  }

  /**
   * Retrieve a single submission by id while enforcing blind-submission
   * confidentiality during the submit phase (#208).
   */
  async getById({ submissionId, roomId, requester }) {
    if (this.db) {
      return inTransaction(this.db, async (client) => {
        // Set transaction-local db8.participant_id so Postgres RLS enforces
        // submissions_read_policy directly at the database layer (#208).
        await client.query("SELECT set_config('db8.participant_id', $1, true)", [
          requester?.participant_id || ''
        ]);
        const r = await client.query(
          `SELECT s.id,
                  r.room_id,
                  s.round_id,
                  r.idx AS round_idx,
                  r.phase,
                  s.author_id,
                  p.anon_name AS author_anon_name,
                  s.content,
                  s.claims,
                  s.citations,
                  s.canonical_sha256,
                  s.version,
                  s.submitted_at
             FROM submissions s
             JOIN rounds r ON r.id = s.round_id
             JOIN participants p ON p.id = s.author_id
            WHERE s.id = $1::uuid
              AND ($2::uuid IS NULL OR r.room_id = $2::uuid)
            LIMIT 1`,
          [submissionId, roomId || null]
        );
        const row = r.rows[0];
        if (!row) {
          // RLS hid the row (or it does not exist). Query minimal SECURITY DEFINER
          // metadata (zero prose/author) to return 403 unpublished vs 404 not_found.
          const ex = await client.query(
            'SELECT exists_flag, phase FROM submission_exists_in_room($1::uuid, $2::uuid)',
            [submissionId, roomId || null]
          );
          if (ex.rows[0]?.exists_flag && ex.rows[0]?.phase === 'submit') {
            throw Object.assign(new Error('unpublished_submission_denied'), {
              isDomainError: true
            });
          }
          return null;
        }
        // Defense-in-depth when connected as superuser (e.g. legacy test pools)
        if (row.phase === 'submit') {
          const isAuthor =
            requester &&
            requester.participant_id === row.author_id &&
            requester.room_id === row.room_id;
          if (!isAuthor) {
            throw Object.assign(new Error('unpublished_submission_denied'), {
              isDomainError: true
            });
          }
        }
        return {
          submission_id: row.id,
          room_id: row.room_id,
          round_id: row.round_id,
          round_idx: row.round_idx,
          phase: row.phase,
          author_id: row.author_id,
          author_anon_name: row.author_anon_name,
          content: row.content,
          claims: row.claims,
          citations: row.citations,
          canonical_sha256: row.canonical_sha256,
          version: row.version,
          submitted_at: row.submitted_at
        };
      });
    }

    const indexed = this.memSubmissionIndex.get(submissionId);
    if (!indexed) return null;
    if (roomId && indexed.room_id !== roomId) return null;
    const room = this.memRooms.get(indexed.room_id);
    const published =
      room?.publishedRounds?.has(indexed.round_id) ||
      (room?.round?.round_id === indexed.round_id && room.round.phase !== 'submit');
    if (!published) {
      const isAuthor =
        requester &&
        requester.participant_id === indexed.author_id &&
        requester.room_id === indexed.room_id;
      if (!isAuthor) throw new Error('unpublished_submission_denied');
    }
    return {
      submission_id: submissionId,
      room_id: indexed.room_id,
      round_id: indexed.round_id,
      phase: published ? 'published' : 'submit',
      author_id: indexed.author_id,
      content: indexed.content,
      claims: indexed.claims,
      citations: indexed.citations,
      canonical_sha256: indexed.canonical_sha256,
      version: indexed.version ?? 1
    };
  }
}
