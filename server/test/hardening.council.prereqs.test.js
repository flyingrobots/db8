import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import http from 'node:http';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import supertest from 'supertest';
import app, { __setDbPool } from '../rpc.js';
import { createSigner, buildJournalCore, finalizeJournal } from '../journal.js';

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['bin/db8.js', ...args], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += String(d)));
    p.stderr.on('data', (d) => (err += String(d)));
    p.on('close', (code) => resolve({ code, out: out.trim(), err: err.trim() }));
  });
}

function validClaim() {
  return {
    id: 'c1',
    term: {
      kind: 'claim',
      subject: { kind: 'named', name: 'architecture' },
      predicate: 'uses',
      object: 'event_log'
    },
    support: [{ kind: 'logic', ref: 'deterministic replay' }]
  };
}

describe('PR1 hardening prerequisites (issues #201, #208, #209, #210, #259)', () => {
  beforeEach(() => {
    __setDbPool(null);
  });

  afterEach(() => {
    __setDbPool(null);
  });

  it('mints a signed EdDSA JWT instead of alg:none on /auth/verify (#201)', async () => {
    const roomId = crypto.randomUUID();
    const participantId = crypto.randomUUID();
    const cRes = await supertest(app)
      .get('/auth/challenge')
      .query({ room_id: roomId, participant_id: participantId });
    expect(cRes.status).toBe(200);

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const sig = crypto.sign(null, Buffer.from(cRes.body.nonce), privateKey);
    const pubDer = publicKey.export({ format: 'der', type: 'spki' });

    const vRes = await supertest(app)
      .post('/auth/verify')
      .send({
        room_id: roomId,
        participant_id: participantId,
        nonce: cRes.body.nonce,
        signature_kind: 'ed25519',
        sig_b64: sig.toString('base64'),
        public_key_b64: pubDer.toString('base64')
      });

    expect(vRes.status).toBe(200);
    const parts = String(vRes.body.jwt).split('.');
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    expect(header.alg).toBe('EdDSA');
    expect(parts[2]).not.toBe('sig');
    expect(Buffer.from(parts[2], 'base64url').length).toBe(64);
  });

  it('rejects forged or mismatched Bearer tokens on submission.create (#210)', async () => {
    const createRes = await supertest(app)
      .post('/rpc/room.create')
      .send({ topic: 'Auth test room', cfg: { participant_count: 2 } });
    expect(createRes.status).toBe(200);
    const roomId = createRes.body.room_id;

    const roomRes = await supertest(app).get('/rpc/room.get').query({ room_id: roomId });
    const [p1, p2] = roomRes.body.participants;
    const stateRes = await supertest(app).get('/state').query({ room_id: roomId });
    const roundId = stateRes.body.round.round_id;

    // 1. Forged alg:none token must be rejected with 401
    const forgedHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString(
      'base64url'
    );
    const forgedPayload = Buffer.from(
      JSON.stringify({ room_id: roomId, participant_id: p1.id, exp: 4102444800 })
    ).toString('base64url');
    const forgedJwt = `${forgedHeader}.${forgedPayload}.sig`;

    const forgedRes = await supertest(app)
      .post('/rpc/submission.create')
      .set('Authorization', `Bearer ${forgedJwt}`)
      .send({
        room_id: roomId,
        round_id: roundId,
        author_id: p1.id,
        phase: 'submit',
        deadline_unix: 0,
        content: 'Forged attempt',
        claims: [validClaim()],
        citations: [{ url: 'https://example.com/1' }, { url: 'https://example.com/2' }],
        client_nonce: 'forged-nonce-1234'
      });
    expect(forgedRes.status).toBe(401);
    expect(forgedRes.body.error).toBe('invalid_token');

    // 2. Real token for p2 cannot submit as p1 (403 actor_mismatch)
    const cRes = await supertest(app)
      .get('/auth/challenge')
      .query({ room_id: roomId, participant_id: p2.id });
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const sig = crypto.sign(null, Buffer.from(cRes.body.nonce), privateKey);
    const vRes = await supertest(app)
      .post('/auth/verify')
      .send({
        room_id: roomId,
        participant_id: p2.id,
        nonce: cRes.body.nonce,
        signature_kind: 'ed25519',
        sig_b64: sig.toString('base64'),
        public_key_b64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
      });
    expect(vRes.status).toBe(200);

    const impersonateRes = await supertest(app)
      .post('/rpc/submission.create')
      .set('Authorization', `Bearer ${vRes.body.jwt}`)
      .send({
        room_id: roomId,
        round_id: roundId,
        author_id: p1.id,
        phase: 'submit',
        deadline_unix: 0,
        content: 'Impersonation attempt',
        claims: [validClaim()],
        citations: [{ url: 'https://example.com/1' }, { url: 'https://example.com/2' }],
        client_nonce: 'impersonate-nonce-1234'
      });
    expect(impersonateRes.status).toBe(403);
    expect(impersonateRes.body.error).toBe('actor_mismatch');
  });

  it('denies non-author reads of unpublished submissions via GET /rpc/submission.get (#208)', async () => {
    const createRes = await supertest(app)
      .post('/rpc/room.create')
      .send({ topic: 'Blind confidentiality room', cfg: { participant_count: 2 } });
    const roomId = createRes.body.room_id;
    const roomRes = await supertest(app).get('/rpc/room.get').query({ room_id: roomId });
    const [p1, p2] = roomRes.body.participants;
    const stateRes = await supertest(app).get('/state').query({ room_id: roomId });
    const roundId = stateRes.body.round.round_id;

    // Mint tokens for p1 and p2
    async function mintToken(pid) {
      const cRes = await supertest(app)
        .get('/auth/challenge')
        .query({ room_id: roomId, participant_id: pid });
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      const sig = crypto.sign(null, Buffer.from(cRes.body.nonce), privateKey);
      const vRes = await supertest(app)
        .post('/auth/verify')
        .send({
          room_id: roomId,
          participant_id: pid,
          nonce: cRes.body.nonce,
          signature_kind: 'ed25519',
          sig_b64: sig.toString('base64'),
          public_key_b64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
        });
      return vRes.body.jwt;
    }

    const tok1 = await mintToken(p1.id);
    const tok2 = await mintToken(p2.id);

    const subRes = await supertest(app)
      .post('/rpc/submission.create')
      .set('Authorization', `Bearer ${tok1}`)
      .send({
        room_id: roomId,
        round_id: roundId,
        author_id: p1.id,
        phase: 'submit',
        deadline_unix: 0,
        content: 'CONFIDENTIAL_PROPOSAL_ALPHA',
        claims: [validClaim()],
        citations: [{ url: 'https://example.com/1' }, { url: 'https://example.com/2' }],
        client_nonce: 'secret-nonce-1234'
      });
    expect(subRes.status).toBe(200);
    const submissionId = subRes.body.submission_id;

    // Competing participant p2 MUST be denied
    const denied = await supertest(app)
      .get('/rpc/submission.get')
      .set('Authorization', `Bearer ${tok2}`)
      .query({ room_id: roomId, submission_id: submissionId });
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('unpublished_submission_denied');
    expect(JSON.stringify(denied.body)).not.toContain('CONFIDENTIAL_PROPOSAL_ALPHA');

    // Unauthenticated caller MUST also be denied
    const anonDenied = await supertest(app)
      .get('/rpc/submission.get')
      .query({ room_id: roomId, submission_id: submissionId });
    expect(anonDenied.status).toBe(403);
    expect(anonDenied.body.error).toBe('unpublished_submission_denied');

    // Author p1 CAN read their own unpublished submission
    const selfRead = await supertest(app)
      .get('/rpc/submission.get')
      .set('Authorization', `Bearer ${tok1}`)
      .query({ room_id: roomId, submission_id: submissionId });
    expect(selfRead.status).toBe(200);
    expect(selfRead.body.submission.content).toBe('CONFIDENTIAL_PROPOSAL_ALPHA');
  });

  it('rejects tampered journal core and untrusted pubkey in db8 journal verify (#209)', async () => {
    const signer = createSigner({ canonMode: 'jcs' });
    const core = buildJournalCore({
      room_id: crypto.randomUUID(),
      round_id: crypto.randomUUID(),
      idx: 0,
      phase: 'published',
      submit_deadline_unix: 100,
      published_at_unix: 101,
      continue_vote_close_unix: 131,
      continue_tally: { yes: 1, no: 2 },
      transcript_hashes: ['a'.repeat(64)],
      prev_hash: null
    });
    const honest = finalizeJournal({ core, signer });
    const tampered = JSON.parse(JSON.stringify(honest));
    tampered.core.continue_tally.yes = 99;

    const otherSigner = createSigner({ canonMode: 'jcs' });

    let mode = 'tampered';
    const srv = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, journal: mode === 'tampered' ? tampered : honest }));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      // 1. Tampered core must fail verification even though signature over stale hash is valid
      const r1 = await runCli(['journal', 'verify', '--json'], {
        DB8_API_URL: url,
        DB8_ROOM_ID: core.room_id
      });
      expect(r1.code).toBe(2);
      expect(JSON.parse(r1.out).ok).toBe(false);

      // 2. Honest journal passes with matching pinned pubkey
      mode = 'honest';
      const r2 = await runCli(['journal', 'verify', '--pubkey', signer.publicKeyB64, '--json'], {
        DB8_API_URL: url,
        DB8_ROOM_ID: core.room_id
      });
      expect(r2.code).toBe(0);
      expect(JSON.parse(r2.out).ok).toBe(true);

      // 3. Honest journal signed by another key fails when pinned pubkey differs
      const r3 = await runCli(
        ['journal', 'verify', '--pubkey', otherSigner.publicKeyB64, '--json'],
        {
          DB8_API_URL: url,
          DB8_ROOM_ID: core.room_id
        }
      );
      expect(r3.code).toBe(2);
      expect(JSON.parse(r3.out).ok).toBe(false);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  it('fails closed with 503 database_unavailable on read endpoints when DB fails (#259)', async () => {
    const brokenPool = {
      query: async () => {
        const err = new Error('connect ECONNREFUSED 127.0.0.1:54329');
        err.code = 'ECONNREFUSED';
        throw err;
      }
    };
    __setDbPool(brokenPool, { configured: true });

    const roomId = crypto.randomUUID();
    const roundId = crypto.randomUUID();

    const sRes = await supertest(app).get('/state').query({ room_id: roomId });
    expect(sRes.status).toBe(503);
    expect(sRes.body.error).toBe('database_unavailable');

    const pRes = await supertest(app)
      .get('/rpc/participant')
      .query({ room_id: roomId, participant_id: 'judge-fake-id' });
    expect(pRes.status).toBe(503);
    expect(pRes.body.error).toBe('database_unavailable');

    const scRes = await supertest(app).get('/rpc/scores.get').query({ round_id: roundId });
    expect(scRes.status).toBe(503);
    expect(scRes.body.error).toBe('database_unavailable');

    const repRes = await supertest(app)
      .get('/rpc/reputation.get')
      .query({ participant_id: crypto.randomUUID() });
    expect(repRes.status).toBe(503);
    expect(repRes.body.error).toBe('database_unavailable');
  });
});
