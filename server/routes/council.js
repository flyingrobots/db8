import express from 'express';
import { ZodError } from 'zod';
import {
  CouncilInitIn,
  CouncilPacketFreezeIn,
  CouncilSubmissionIn,
  CouncilPublishIn,
  CouncilAdvanceIn,
  CouncilSynthesisIn,
  CouncilDecisionIn,
  CouncilParticipantBindIn,
  CouncilAckIn,
  CouncilDispatchRecordIn,
  CouncilArtifactCreateIn,
  CouncilArtifactRecordIn
} from '../council/schemas.js';
import { validateTerm } from '../claims/terms.js';
import { sendIfDatabaseUnavailable } from '../database-unavailable.js';
import { assertActorMatches } from '../auth-tokens.js';

function termErrors(claims) {
  if (!Array.isArray(claims)) return [];
  const out = [];
  for (const [index, claim] of claims.entries()) {
    if (claim?.term === undefined) continue;
    const result = validateTerm(claim.term);
    if (result.ok) continue;
    for (const error of result.errors) {
      out.push({ claim_id: claim?.id ?? null, claim_index: index, ...error });
    }
  }
  return out;
}

function handleCouncilError(res, err) {
  if (sendIfDatabaseUnavailable(res, err)) return;
  if (err instanceof ZodError) {
    return res.status(400).json({
      ok: false,
      error: 'malformed_submission',
      details: err.issues.map((i) => ({
        path: i.path.join('.') || '(root)',
        message: i.message
      }))
    });
  }
  const status = err?.status || 400;
  return res.status(status).json({
    ok: false,
    error: err?.code || err?.message || 'council_error',
    message: err?.message || String(err),
    ...(err?.details ? { details: err.details } : {})
  });
}

export function createCouncilRouter({ councilService, requireDbInProduction }) {
  const router = express.Router();

  router.post('/rpc/council.init', requireDbInProduction, async (req, res) => {
    try {
      const input = CouncilInitIn.parse(req.body);
      const result = await councilService.initCouncil(input);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.post('/rpc/council.packet.freeze', requireDbInProduction, async (req, res) => {
    try {
      const input = CouncilPacketFreezeIn.parse(req.body);
      if (
        !assertActorMatches(req, res, {
          roomId: input.room_id,
          participantId: input.frozen_by
        })
      ) {
        return;
      }
      const result = await councilService.freezePacket(input, req.auth);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.post('/rpc/council.submit', requireDbInProduction, async (req, res) => {
    try {
      const invalidTerms = termErrors(req.body?.claims);
      if (invalidTerms.length > 0) {
        return res.status(400).json({
          ok: false,
          error: 'invalid_claim_term',
          details: invalidTerms
        });
      }
      const input = CouncilSubmissionIn.parse(req.body);
      if (
        !assertActorMatches(req, res, {
          roomId: input.room_id,
          participantId: input.author_id
        })
      ) {
        return;
      }
      const result = await councilService.submitTurn(input, req.auth);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.post('/rpc/council.publish', requireDbInProduction, async (req, res) => {
    try {
      const input = CouncilPublishIn.parse(req.body);
      if (
        !assertActorMatches(req, res, {
          roomId: input.room_id,
          participantId: input.actor_id
        })
      ) {
        return;
      }
      const result = await councilService.publishRound(input, req.auth);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.post('/rpc/council.advance', requireDbInProduction, async (req, res) => {
    try {
      const input = CouncilAdvanceIn.parse(req.body);
      if (
        !assertActorMatches(req, res, {
          roomId: input.room_id,
          participantId: input.actor_id
        })
      ) {
        return;
      }
      const result = await councilService.advanceRound(input, req.auth);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.post('/rpc/council.synthesis', requireDbInProduction, async (req, res) => {
    try {
      const input = CouncilSynthesisIn.parse(req.body);
      if (
        !assertActorMatches(req, res, {
          roomId: input.room_id,
          participantId: input.author_id
        })
      ) {
        return;
      }
      const result = await councilService.submitSynthesis(input, req.auth);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.post('/rpc/council.decide', requireDbInProduction, async (req, res) => {
    try {
      const input = CouncilDecisionIn.parse(req.body);
      if (
        !assertActorMatches(req, res, {
          roomId: input.room_id,
          participantId: input.judge_id
        })
      ) {
        return;
      }
      const result = await councilService.recordDecision(input, req.auth);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.post('/rpc/council.participant.bind', requireDbInProduction, async (req, res) => {
    try {
      const input = CouncilParticipantBindIn.parse(req.body);
      if (!assertActorMatches(req, res, { roomId: input.room_id })) {
        return;
      }
      const participant = await councilService.bindOrUpdateParticipant(input, req.auth);
      return res.json({ ok: true, participant });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.post('/rpc/council.dispatch.record', requireDbInProduction, async (req, res) => {
    try {
      const input = CouncilDispatchRecordIn.parse(req.body);
      if (!assertActorMatches(req, res, { roomId: input.room_id })) {
        return;
      }
      const result = await councilService.recordDispatch(input, req.auth);
      return res.json({ ok: true, ...result });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.post('/rpc/council.ack', requireDbInProduction, async (req, res) => {
    try {
      const input = CouncilAckIn.parse(req.body);
      if (
        !assertActorMatches(req, res, {
          roomId: input.room_id,
          participantId: input.participant_id
        })
      ) {
        return;
      }
      const result = await councilService.recordAck(input);
      return res.json(result);
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.post('/rpc/council.artifact.create', requireDbInProduction, async (req, res) => {
    try {
      const input = CouncilArtifactCreateIn.parse(req.body);
      if (!assertActorMatches(req, res, { roomId: input.room_id })) {
        return;
      }
      const artifact = await councilService.createArtifact(input, req.auth);
      return res.json({ ok: true, artifact });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.post('/rpc/council.artifact.record', requireDbInProduction, async (req, res) => {
    try {
      const input = CouncilArtifactRecordIn.parse(req.body);
      if (!assertActorMatches(req, res, { roomId: input.room_id })) {
        return;
      }
      const artifact = await councilService.recordArtifactStatus(input, req.auth);
      return res.json({ ok: true, artifact });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.get('/rpc/council.artifacts', requireDbInProduction, async (req, res) => {
    try {
      const roomId = String(req.query.room_id || '');
      if (!roomId) return res.status(400).json({ ok: false, error: 'missing_room_id' });
      if (!assertActorMatches(req, res, { roomId })) return;
      const includeVerified =
        req.query.include_verified === '1' || req.query.include_verified === 'true';
      const artifacts = await councilService.listArtifactsForSync({
        roomId,
        includeVerified,
        requester: req.auth
      });
      return res.json({ ok: true, artifacts });
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.get('/rpc/council.state', requireDbInProduction, async (req, res) => {
    try {
      const roomId = String(req.query.room_id || '');
      if (!roomId) return res.status(400).json({ ok: false, error: 'missing_room_id' });
      if (!assertActorMatches(req, res, { roomId })) return;
      const state = await councilService.getCouncilState({ roomId, requester: req.auth });
      return res.json(state);
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  router.get('/rpc/council.next', requireDbInProduction, async (req, res) => {
    try {
      const roomId = String(req.query.room_id || '');
      if (!roomId) return res.status(400).json({ ok: false, error: 'missing_room_id' });
      if (!assertActorMatches(req, res, { roomId })) return;
      const next = await councilService.getNextActions({ roomId, requester: req.auth });
      return res.json(next);
    } catch (err) {
      return handleCouncilError(res, err);
    }
  });

  return router;
}
