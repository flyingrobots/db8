import crypto from 'node:crypto';
import { DatabaseUnavailableError, queryOrUnavailable } from '../database-unavailable.js';

/**
 * ScoringService handles judge scores and reputation.
 */
export class ScoringService {
  constructor({ dbRef }) {
    this.dbRef = dbRef;
  }

  get pool() {
    return this.dbRef.pool;
  }

  async submitScore(input) {
    if (this.pool) {
      const r = await queryOrUnavailable(
        this.pool,
        'SELECT score_submit($1::uuid,$2::uuid,$3::uuid,$4::int,$5::int,$6::int,$7::int,$8::int,$9::text) AS id',
        [
          input.round_id,
          input.judge_id,
          input.participant_id,
          input.e,
          input.r,
          input.c,
          input.v,
          input.y,
          input.client_nonce
        ]
      );
      return { score_id: r.rows[0].id };
    }
    // Memory mode keeps no scores; the id only acknowledges the request.
    return { score_id: crypto.randomUUID() };
  }

  async getScores(roundId) {
    if (this.dbRef.configured && !this.pool) {
      throw new DatabaseUnavailableError('not_stored');
    }
    if (this.pool) {
      const r = await queryOrUnavailable(
        this.pool,
        'SELECT * FROM view_score_aggregates WHERE round_id = $1',
        [roundId],
        { wrote: false }
      );
      return r.rows.map((row) => ({
        ...row,
        avg_e: Number(row.avg_e),
        avg_r: Number(row.avg_r),
        avg_c: Number(row.avg_c),
        avg_v: Number(row.avg_v),
        avg_y: Number(row.avg_y),
        composite_score: Number(row.composite_score),
        judge_count: Number(row.judge_count)
      }));
    }
    return [];
  }

  async getReputation(participantId, tag = null) {
    if (this.dbRef.configured && !this.pool) {
      throw new DatabaseUnavailableError('not_stored');
    }
    if (this.pool) {
      if (tag) {
        const r = await queryOrUnavailable(
          this.pool,
          'SELECT elo FROM reputation_tag WHERE participant_id = $1 AND tag = $2',
          [participantId, tag],
          { wrote: false }
        );
        return Number(r.rows[0]?.elo || 1200);
      }
      const r = await queryOrUnavailable(
        this.pool,
        'SELECT elo FROM reputation WHERE participant_id = $1',
        [participantId],
        { wrote: false }
      );
      return Number(r.rows[0]?.elo || 1200);
    }
    return 1200;
  }

  async updateReputations(roundId) {
    if (this.pool) {
      // An outage is reported, not answered as done (#257).
      await queryOrUnavailable(this.pool, 'SELECT reputation_update_round($1::uuid)', [roundId]);
    }
    return true;
  }
}
