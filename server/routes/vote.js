import express from 'express';
import { ContinueVote, FinalVote } from '../schemas.js';
import { sendIfDatabaseUnavailable } from '../database-unavailable.js';
import { assertActorMatches } from '../auth-tokens.js';

export function createVoteRouter({ voteService, requireDbInProduction }) {
  const router = express.Router();

  // vote.continue
  router.post('/rpc/vote.continue', requireDbInProduction, async (req, res) => {
    try {
      const input = ContinueVote.parse(req.body);
      if (!assertActorMatches(req, res, { roomId: input.room_id, participantId: input.voter_id })) {
        return;
      }
      const result = await voteService.castContinueVote(input);
      return res.json({ ok: true, ...result });
    } catch (err) {
      if (sendIfDatabaseUnavailable(res, err)) return;
      console.error('[vote.continue] error:', err);
      return res.status(400).json({ ok: false, error: err?.message || String(err) });
    }
  });

  // vote.final
  router.post('/rpc/vote.final', requireDbInProduction, async (req, res) => {
    try {
      const input = FinalVote.parse(req.body);
      if (!assertActorMatches(req, res, { participantId: input.voter_id })) {
        return;
      }
      const result = await voteService.castFinalVote(input);
      return res.json({ ok: true, ...result });
    } catch (err) {
      if (sendIfDatabaseUnavailable(res, err)) return;
      const msg = String(err?.message || '');
      console.error('[vote.final] error:', err);
      if (/not a participant/.test(msg)) return res.status(403).json({ ok: false, error: msg });
      return res.status(400).json({ ok: false, error: msg || String(err) });
    }
  });

  return router;
}
