import express from 'express';
import { SubmissionIn, SubmissionFlag } from '../schemas.js';
import { validateTerm } from '../claims/terms.js';
import { queryOrUnavailable, sendIfDatabaseUnavailable } from '../database-unavailable.js';
import { assertActorMatches } from '../auth-tokens.js';

// Runs against the *raw* body, before SubmissionIn.parse.
//
// Placed after the parse it was unreachable: the schema field already delegates
// to validateTerm, so an invalid term throws first and this saw only
// already-validated claims — always returning an empty array while re-walking
// every term a second time on the request thread.
//
// Before the parse it does what it was meant to: name the offending claim and
// return the term's own error paths, where a schema failure arrives as a
// serialized Zod issue list.
function termErrors(claims) {
  if (!Array.isArray(claims)) return [];
  const out = [];
  for (const [index, claim] of claims.entries()) {
    // A missing term is a shape problem; let the schema say so in its own words
    // rather than reporting it twice in two formats.
    if (claim?.term === undefined) continue;
    const result = validateTerm(claim.term);
    if (result.ok) continue;
    for (const error of result.errors) {
      out.push({ claim_id: claim?.id ?? null, claim_index: index, ...error });
    }
  }
  return out;
}

export function createSubmissionRouter({ submissionService, requireDbInProduction, memFlags }) {
  const router = express.Router();

  // submission.create
  router.post('/rpc/submission.create', requireDbInProduction, async (req, res) => {
    try {
      const invalid = termErrors(req.body?.claims);
      if (invalid.length > 0) {
        return res.status(400).json({ ok: false, error: 'invalid_claim_term', details: invalid });
      }

      const input = SubmissionIn.parse(req.body);
      if (
        !assertActorMatches(req, res, { roomId: input.room_id, participantId: input.author_id })
      ) {
        return;
      }
      const result = await submissionService.create(input, { forceDlq: req.body._force_dlq });
      return res.json({ ok: true, ...result });
    } catch (err) {
      if (sendIfDatabaseUnavailable(res, err)) return;
      // A predicate outside the room's declared vocabulary (#244), reported in
      // the same shape as any other invalid term.
      if (err.message === 'invalid_claim_term')
        return res
          .status(400)
          .json({ ok: false, error: 'invalid_claim_term', details: err.details ?? [] });
      if (err.message === 'forced_failure_queued')
        return res.status(500).json({ ok: false, error: err.message });
      if (err.message === 'deadline_passed' || err.message === 'invalid_nonce')
        return res.status(400).json({ ok: false, error: err.message });
      // One submission per participant per round (#237): a superseded nonce
      // and a replacement after the round closed conflict with what is stored.
      if (
        err.message === 'nonce_superseded' ||
        err.message === 'submission_closed' ||
        err.message === 'nonce_reused'
      )
        return res.status(409).json({ ok: false, error: err.message });
      return res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // submission.get — enforces submission confidentiality before publication (#208)
  router.get('/rpc/submission.get', requireDbInProduction, async (req, res) => {
    try {
      const submissionId = String(req.query.submission_id || '');
      const roomId = req.query.room_id ? String(req.query.room_id) : undefined;
      if (!submissionId) {
        return res.status(400).json({ ok: false, error: 'missing_submission_id' });
      }
      const result = await submissionService.getById({
        submissionId,
        roomId,
        requester: req.auth
      });
      if (!result) {
        return res.status(404).json({ ok: false, error: 'submission_not_found' });
      }
      return res.json({ ok: true, submission: result });
    } catch (err) {
      if (sendIfDatabaseUnavailable(res, err)) return;
      if (err?.message === 'unpublished_submission_denied') {
        return res.status(403).json({
          ok: false,
          error: 'unpublished_submission_denied',
          message: 'Unpublished submissions cannot be accessed by competing participants.'
        });
      }
      return res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // submission.flag
  router.post('/rpc/submission.flag', requireDbInProduction, async (req, res) => {
    try {
      const input = SubmissionFlag.parse(req.body);
      if (!assertActorMatches(req, res, { participantId: input.reporter_id })) {
        return;
      }
      const db = submissionService.db;
      if (db) {
        const r = await queryOrUnavailable(
          db,
          'SELECT submission_flag($1::uuid,$2::uuid,$3::text,$4::text) AS count',
          [input.submission_id, input.reporter_id, input.reporter_role, input.reason]
        );
        return res.json({ ok: true, flag_count: Number(r.rows[0].count) });
      }
      // Memory mode: no database is configured.
      if (!submissionService.memSubmissionIndex.has(input.submission_id)) {
        return res.status(404).json({ ok: false, error: 'submission_not_found' });
      }
      const flags = memFlags.get(input.submission_id) || new Map();
      if (flags.has(input.reporter_id)) {
        return res.json({ ok: true, flag_count: flags.size, note: 'duplicate_flag' });
      }
      flags.set(input.reporter_id, {
        role: input.reporter_role,
        reason: input.reason,
        created_at: new Date().toISOString()
      });
      memFlags.set(input.submission_id, flags);
      return res.json({ ok: true, flag_count: flags.size });
    } catch (err) {
      if (sendIfDatabaseUnavailable(res, err)) return;
      return res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  return router;
}
