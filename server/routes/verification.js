import express from 'express';
import { VerifySubmit } from '../schemas.js';
import { sendIfDatabaseUnavailable } from '../database-unavailable.js';
import { assertActorMatches } from '../auth-tokens.js';

export function createVerificationRouter({ verificationService, requireDbInProduction }) {
  const router = express.Router();

  // verify.submit
  router.post('/rpc/verify.submit', requireDbInProduction, async (req, res) => {
    try {
      const input = VerifySubmit.parse(req.body);
      if (!assertActorMatches(req, res, { participantId: input.reporter_id })) {
        return;
      }
      const result = await verificationService.submitVerdict(input);
      return res.json({ ok: true, ...result });
    } catch (err) {
      // A configured database that failed is not the caller's fault, and the
      // verdict was not recorded. 503 says both.
      if (sendIfDatabaseUnavailable(res, err)) return;
      if (err?.message === 'verdict_capacity_reached')
        return res.status(503).json({ ok: false, error: err.message });
      return res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // verify/summary
  router.get('/verify/summary', async (req, res) => {
    try {
      const roundId = String(req.query.round_id);
      const rows = await verificationService.getSummary(roundId);
      return res.json({ ok: true, rows });
    } catch (err) {
      if (sendIfDatabaseUnavailable(res, err)) return;
      return res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  return router;
}
