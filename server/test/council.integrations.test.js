import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile as _execFile } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import request from 'supertest';
import app, { __setDbPool } from '../rpc.js';
import { discoverRexSessions, inspectRexBinding, dispatchCouncilNotice } from '../council/rex.js';
import {
  archiveAndVerifyArtifact,
  syncRoomArtifacts,
  buildReaderProvenance
} from '../council/reader.js';

const execFile = promisify(_execFile);
const describeDb = process.env.DB8_TEST_PG ? describe : describe.skip;
const dbUrl =
  process.env.DB8_TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgresql://postgres:test@localhost:54329/db8_test';

describe('Rex & Reader unit contract checks', () => {
  it('discovers Rex sessions and blocks using immutable IDs and handles renamed sessions', async () => {
    const fakeRex = async (args) => {
      if (args[0] === 'ls') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            sessions: [{ session_id: 'session:1111', label: 'renamed-council-lab' }]
          }),
          stderr: ''
        };
      }
      if (args[0] === 'block' && args[1] === 'ls') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            blocks: [
              {
                block_id: 'block:2222',
                window_id: 'window:3333',
                label: 'shell',
                flavor: 'com.example.terminal.shell',
                placement: 'placed'
              }
            ]
          }),
          stderr: ''
        };
      }
      if (args[0] === 'block' && args[1] === 'inspect') {
        expect(args).toContain('-s');
        expect(args).toContain('session:1111');
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            session_id: 'session:1111',
            block: { block_id: 'block:2222', window_id: 'window:3333', label: 'shell' }
          }),
          stderr: ''
        };
      }
      if (args[0] === 'session' && args[1] === 'inspect') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            session_id: 'session:1111',
            label: 'renamed-council-lab'
          }),
          stderr: ''
        };
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unexpected command' };
    };

    const disc = await discoverRexSessions({ runCmd: fakeRex });
    expect(disc.ok).toBe(true);
    expect(disc.sessions).toHaveLength(1);
    expect(disc.sessions[0].blocks[0].block_id).toBe('block:2222');

    const insp = await inspectRexBinding(
      {
        rex_session_id: 'session:1111',
        rex_pane_id: 'block:2222',
        rex_label: 'old-label'
      },
      { runCmd: fakeRex }
    );
    expect(insp.ok).toBe(true);
    expect(insp.renamed).toBe(true);
    expect(insp.current_label).toBe('renamed-council-lab');
  });

  it('builds Reader provenance using only Reader-permitted keys', () => {
    const prov = buildReaderProvenance({
      room_id: '00000000-0000-4000-8000-000000000001',
      round_idx: 1,
      revision: 2,
      artifact_kind: 'rebuttal',
      content_sha256: 'a'.repeat(64),
      provenance: {
        project: 'the-blueprint',
        author: 'researcher_a',
        extra_disallowed_key: 'must_not_appear'
      }
    });
    expect(Object.keys(prov).sort()).toEqual(['author', 'project', 'report_date', 'source']);
    expect(prov.extra_disallowed_key).toBeUndefined();
  });
});

describeDb('Rex dispatch, Reader archival fault injection, and db8 council CLI (Postgres)', () => {
  let pool;
  let server;
  let apiUrl;
  let tmpDir;
  const createdRooms = [];

  beforeEach(async () => {
    pool = new pg.Pool({ connectionString: dbUrl });
    __setDbPool(pool);
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    apiUrl = `http://127.0.0.1:${server.address().port}`;
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'db8-council-int-'));
  });

  afterEach(async () => {
    await new Promise((r) => server.close(r));
    __setDbPool(null);
    for (const roomId of createdRooms.splice(0)) {
      await pool.query('DELETE FROM rooms WHERE id = $1::uuid', [roomId]).catch(() => {});
    }
    await pool.end();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  function makeApiFetch(token) {
    return async (endpoint, body = null) => {
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
      const res = await fetch(`${apiUrl}${endpoint}`, {
        method: body === null ? 'GET' : 'POST',
        headers,
        body: body === null ? undefined : JSON.stringify(body)
      });
      const json = await res.json();
      if (!res.ok || json.ok === false) {
        throw Object.assign(new Error(json.message || json.error), {
          status: res.status,
          body: json
        });
      }
      return json;
    };
  }

  async function initRoom() {
    const res = await request(app)
      .post('/rpc/council.init')
      .send({
        topic: 'Integration Fault Matrix Room',
        participants: [
          { anon_name: 'james', role: 'judge' },
          { anon_name: 'mod', role: 'moderator' },
          {
            anon_name: 'res_online',
            role: 'debater',
            rex_session_id: 'session:online',
            rex_pane_id: 'block:online',
            rex_label: 'initial-name'
          },
          {
            anon_name: 'res_offline',
            role: 'debater',
            rex_session_id: 'session:offline',
            rex_pane_id: 'block:offline',
            rex_label: 'offline-pane'
          }
        ],
        client_nonce: `int-${crypto.randomUUID()}`
      })
      .expect(200);
    createdRooms.push(res.body.room_id);
    const byName = Object.fromEntries(res.body.participants.map((p) => [p.anon_name, p]));
    return { roomId: res.body.room_id, roundId: res.body.round.round_id, p: byName };
  }

  it('handles Rex disconnect, session rename, and crash-safe duplicate dispatch suppression', async () => {
    const { roomId, p } = await initRoom();
    const modFetch = makeApiFetch(p.mod.token);

    await modFetch('/rpc/council.packet.freeze', {
      room_id: roomId,
      research_question: 'Rex resilience test',
      packet_text: '# Frozen Packet\n\nDo not leak unpublished content.'
    });

    const sentCalls = [];
    const fakeRex = async (args) => {
      if (args[0] === 'block' && args[1] === 'inspect') {
        if (args.includes('block:online')) {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              session_id: 'session:online',
              block: { block_id: 'block:online', window_id: 'window:1' }
            }),
            stderr: ''
          };
        }
        return { ok: false, code: 1, stdout: '', stderr: 'block not found' };
      }
      if (args[0] === 'session' && args[1] === 'inspect') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ session_id: 'session:online', label: 'renamed-live-session' }),
          stderr: ''
        };
      }
      if (args[0] === 'send') {
        sentCalls.push(args);
        return { ok: true, code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'send-key') {
        return { ok: true, code: 0, stdout: '', stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unknown' };
    };

    const state1 = await modFetch(`/rpc/council.state?room_id=${roomId}`, null);
    const dispatch1 = await dispatchCouncilNotice({
      apiFetch: modFetch,
      roomId,
      state: state1,
      dispatchKind: 'research_packet',
      workDir: tmpDir,
      packetText: '# Frozen Packet',
      runCmd: fakeRex
    });

    expect(dispatch1.ok).toBe(true);
    expect(sentCalls).toHaveLength(1);
    const onlineRes = dispatch1.results.find((r) => r.anon_name === 'res_online');
    const offlineRes = dispatch1.results.find((r) => r.anon_name === 'res_offline');
    expect(onlineRes.status).toBe('sent');
    expect(offlineRes.status).toBe('disconnected');

    // Reload fresh state (simulating moderator context loss / process restart!)
    const state2 = await modFetch(`/rpc/council.state?room_id=${roomId}`, null);
    const pOnline = state2.participants.find((x) => x.anon_name === 'res_online');
    const pOffline = state2.participants.find((x) => x.anon_name === 'res_offline');
    expect(pOnline.rex_label).toBe('renamed-live-session');
    expect(pOffline.connection_status).toBe('disconnected');

    // council.next surfaces the disconnected participant explicitly
    const next = await modFetch(`/rpc/council.next?room_id=${roomId}`, null);
    expect(next.blocked_participants.map((b) => b.anon_name)).toEqual(['res_offline']);

    // Retrying dispatch after restart MUST NOT send a duplicate message to res_online!
    const dispatch2 = await dispatchCouncilNotice({
      apiFetch: modFetch,
      roomId,
      state: state2,
      dispatchKind: 'research_packet',
      workDir: tmpDir,
      packetText: '# Frozen Packet',
      runCmd: fakeRex
    });
    expect(sentCalls).toHaveLength(1);
    expect(dispatch2.results.find((r) => r.anon_name === 'res_online').skipped).toBe(true);
  });

  it('exercises Reader fault matrix: upload failure retry, unverified UUID pending, mismatched UUID rejected, and intact verification', async () => {
    const { roomId, p } = await initRoom();
    const modFetch = makeApiFetch(p.mod.token);

    await modFetch('/rpc/council.packet.freeze', {
      room_id: roomId,
      research_question: 'Reader resilience test',
      packet_text: '# Reader Archival Test Document\n\nExact original bytes.'
    });

    const seenRequestIds = [];
    let mode = 'upload_fails';

    const faultyReader = async (args) => {
      if (args[0] === 'ingest') {
        const reqJson = JSON.parse(await fs.readFile(args[1], 'utf8'));
        seenRequestIds.push(reqJson.request_id);
        if (mode === 'upload_fails') {
          return { ok: false, code: 1, stdout: '', stderr: 'disk full / vault busy' };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            id: reqJson.request_id,
            status: 'awaiting_filing',
            integrity: 'intact',
            document_path: `/fake/vault/inbox/${reqJson.request_id}/research-packet.md`
          }),
          stderr: ''
        };
      }
      if (args[0] === 'status') {
        const requestedUuid = args[1];
        if (mode === 'status_interrupted') {
          return { ok: false, code: 1, stdout: '', stderr: 'status check interrupted' };
        }
        if (mode === 'uuid_mismatch') {
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              id: crypto.randomUUID(),
              status: 'awaiting_filing',
              integrity: 'intact'
            }),
            stderr: ''
          };
        }
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            id: requestedUuid,
            status: 'awaiting_filing',
            integrity: 'intact',
            document_path: `/fake/vault/inbox/${requestedUuid}/research-packet.md`
          }),
          stderr: ''
        };
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unknown' };
    };

    // Scenario A: Reader upload fails -> retained as 'failed' for retry
    const rFail = await syncRoomArtifacts({
      apiFetch: modFetch,
      roomId,
      stagingDir: path.join(tmpDir, 'stage'),
      runReader: faultyReader
    });
    expect(rFail.ok).toBe(false);
    expect(rFail.results[0].archival_status).toBe('failed');

    // Scenario B: Upload succeeds returning UUID, status verification interrupted -> remains 'uploaded_unverified' (pending!)
    mode = 'status_interrupted';
    const rUnverified = await syncRoomArtifacts({
      apiFetch: modFetch,
      roomId,
      stagingDir: path.join(tmpDir, 'stage'),
      runReader: faultyReader
    });
    expect(rUnverified.ok).toBe(false);
    expect(rUnverified.results[0].archival_status).toBe('uploaded_unverified');
    // Retried with the EXACT same request_id!
    expect(seenRequestIds[0]).toBe(seenRequestIds[1]);

    // council.next STILL reports archive_artifact as pending!
    const nextUnverified = await modFetch(`/rpc/council.next?room_id=${roomId}`, null);
    expect(nextUnverified.permitted_actions.some((a) => a.action === 'archive_artifact')).toBe(
      true
    );

    // Scenario C: Receipt UUID mismatches -> rejected as 'mismatch'
    mode = 'uuid_mismatch';
    const rMismatch = await syncRoomArtifacts({
      apiFetch: modFetch,
      roomId,
      stagingDir: path.join(tmpDir, 'stage'),
      runReader: faultyReader
    });
    expect(rMismatch.ok).toBe(false);
    expect(rMismatch.results[0].archival_status).toBe('mismatch');
    expect(rMismatch.results[0].error).toContain('receipt_uuid_mismatch');

    // Scenario D: Recovery retry verifies intact receipt UUID -> 'verified'!
    mode = 'healthy';
    const rHealthy = await syncRoomArtifacts({
      apiFetch: modFetch,
      roomId,
      stagingDir: path.join(tmpDir, 'stage'),
      runReader: faultyReader
    });
    expect(rHealthy.ok).toBe(true);
    expect(rHealthy.verified).toBe(1);
    expect(rHealthy.results[0].archival_status).toBe('verified');
    expect(rHealthy.results[0].integrity_status).toBe('intact');

    // Confidential staged artifact check: refused before publish
    const stagedRefusal = await archiveAndVerifyArtifact({
      artifact: {
        id: crypto.randomUUID(),
        room_id: roomId,
        archival_status: 'staged_confidential',
        content_sha256: 'a'.repeat(64),
        raw_content: 'secret'
      },
      apiFetch: modFetch,
      runReader: faultyReader
    });
    expect(stagedRefusal.ok).toBe(false);
    expect(stagedRefusal.error).toBe('confidential_artifact_not_publishable');
  });

  it('runs db8 council CLI commands end-to-end against live HTTP API', async () => {
    const cli = path.join(process.cwd(), 'bin', 'db8.js');
    const initFile = path.join(tmpDir, 'init.json');
    await fs.writeFile(
      initFile,
      JSON.stringify({
        topic: 'CLI E2E Council',
        participants: [
          { anon_name: 'james', role: 'judge' },
          { anon_name: 'mod', role: 'moderator' },
          { anon_name: 'r1', role: 'debater' }
        ],
        client_nonce: `cli-init-${crypto.randomUUID()}`
      })
    );

    const envBase = { ...process.env, DB8_API_URL: apiUrl };
    const { stdout: initOut } = await execFile(
      process.execPath,
      [cli, 'council', 'init', '--file', initFile, '--json'],
      { env: envBase }
    );
    const init = JSON.parse(initOut);
    expect(init.ok).toBe(true);
    createdRooms.push(init.room_id);

    const mod = init.participants.find((x) => x.anon_name === 'mod');
    const r1 = init.participants.find((x) => x.anon_name === 'r1');
    const packetFile = path.join(tmpDir, 'packet.md');
    await fs.writeFile(packetFile, '# CLI Research Packet\n\nEvaluate invariants.\n');

    // Freeze packet via CLI
    const { stdout: freezeOut } = await execFile(
      process.execPath,
      [
        cli,
        'council',
        'packet',
        'freeze',
        '--room',
        init.room_id,
        '--file',
        packetFile,
        '--question',
        'Evaluate invariants',
        '--json'
      ],
      { env: { ...envBase, DB8_JWT: mod.token, DB8_PARTICIPANT_ID: mod.participant_id } }
    );
    expect(JSON.parse(freezeOut).ok).toBe(true);

    // Submit proposal via CLI
    const subFile = path.join(tmpDir, 'proposal.json');
    await fs.writeFile(
      subFile,
      JSON.stringify({
        submission_kind: 'proposal',
        content: 'CLI Proposal 1',
        claims: [
          {
            id: 'c1',
            term: {
              kind: 'claim',
              subject: { kind: 'named', name: 'cli_test' },
              predicate: 'verifies',
              object: 'end_to_end'
            },
            support: [{ kind: 'logic', ref: 'tested' }]
          }
        ],
        citations: [{ url: 'https://example.com/cli' }],
        structured_body: {
          recommendations: ['Use db8 CLI'],
          supporting_evidence: ['Deterministic JSON output'],
          assumptions: ['API reachable'],
          alternatives: ['Manual curl'],
          invariants: ['Idempotent nonces'],
          failure_scenarios: ['Network drop'],
          weaknesses: ['Requires local Node'],
          change_conditions: ['None']
        }
      })
    );

    const { stdout: subOut } = await execFile(
      process.execPath,
      [
        cli,
        'council',
        'submit',
        '--room',
        init.room_id,
        '--round',
        init.round.round_id,
        '--file',
        subFile,
        '--json'
      ],
      { env: { ...envBase, DB8_JWT: r1.token, DB8_PARTICIPANT_ID: r1.participant_id } }
    );
    expect(JSON.parse(subOut).ok).toBe(true);

    // Run council step via CLI -> automatically publishes round 0 because all debaters submitted!
    const { stdout: stepOut } = await execFile(
      process.execPath,
      [cli, 'council', 'step', '--room', init.room_id, '--json'],
      { env: { ...envBase, DB8_JWT: mod.token, DB8_PARTICIPANT_ID: mod.participant_id } }
    );
    const step = JSON.parse(stepOut);
    expect(step.ok).toBe(true);
    expect(step.action_taken).toBe('publish_round');
    expect(step.outcome.published_count).toBe(1);
  });
});
