import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import pg from 'pg';
import request from 'supertest';
import app, { __setDbPool } from '../rpc.js';
import { runTick } from '../watcher.js';

const describeDb = process.env.DB8_TEST_PG ? describe : describe.skip;
const adminDbUrl =
  process.env.DB8_TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgresql://postgres:test@localhost:54329/db8_test';

function buildAppDbUrl(baseUrl) {
  const u = new URL(baseUrl);
  u.username = 'db8_app';
  u.password = process.env.DB8_APP_PASSWORD || 'db8_app_dev';
  return u.toString();
}

const appDbUrl = buildAppDbUrl(adminDbUrl);

function sampleClaim(id = 'c1', obj = 'enforced_by_postgres_rls') {
  return {
    id,
    term: {
      kind: 'claim',
      subject: { kind: 'named', name: 'db8_app_role' },
      predicate: 'guarantees',
      object: obj
    },
    support: [{ kind: 'logic', ref: 'NOSUPERUSER NOBYPASSRLS + FORCE ROW LEVEL SECURITY' }]
  };
}

function sampleProposal(secretTag) {
  return {
    recommendations: [`Confidential recommendation ${secretTag}`],
    supporting_evidence: ['Postgres RLS hides unpublished rows even on direct SELECT'],
    assumptions: ['API and watcher connect strictly as db8_app'],
    alternatives: ['Application-layer checks only'],
    invariants: ['Unpublished submissions are unreadable to competing participants at DB layer'],
    failure_scenarios: ['Buggy route omits application-layer phase check'],
    weaknesses: ['Requires SECURITY DEFINER RPCs for narrow non-prose metadata'],
    change_conditions: ['None']
  };
}

describeDb('PostgreSQL non-superuser db8_app role and DB-enforced RLS (#208)', () => {
  let adminPool;
  let appPool;
  const createdRooms = [];

  beforeEach(() => {
    adminPool = new pg.Pool({ connectionString: adminDbUrl });
    appPool = new pg.Pool({ connectionString: appDbUrl });
    __setDbPool(appPool);
  });

  afterEach(async () => {
    __setDbPool(null);
    for (const roomId of createdRooms.splice(0)) {
      await adminPool.query('DELETE FROM rooms WHERE id = $1::uuid', [roomId]).catch(() => {});
    }
    await appPool.end();
    await adminPool.end();
  });

  it('provisions db8_app as NOSUPERUSER NOBYPASSRLS and enforces FORCE RLS on sensitive tables', async () => {
    const roleRes = await appPool.query(
      `SELECT current_user AS cur_user, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
         FROM pg_roles
        WHERE rolname = current_user`
    );
    expect(roleRes.rows[0]).toEqual({
      cur_user: 'db8_app',
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false
    });

    const tblRes = await adminPool.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
        WHERE relname IN ('submissions', 'council_artifacts', 'verification_verdicts', 'final_votes', 'scores')
        ORDER BY relname ASC`
    );
    expect(tblRes.rows).toHaveLength(5);
    for (const row of tblRes.rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
    }

    // Confirm views run with security_invoker so db8_app cannot bypass RLS via views
    const viewRes = await adminPool.query(
      `SELECT relname, reloptions
         FROM pg_class
        WHERE relname IN ('submissions_view', 'submissions_with_flags_view', 'verification_verdicts_view')
        ORDER BY relname ASC`
    );
    expect(viewRes.rows).toHaveLength(3);
    for (const v of viewRes.rows) {
      expect(v.reloptions).toContain('security_invoker=true');
      expect(v.reloptions).toContain('security_barrier=true');
    }
  });

  it('blocks unpublished submission & confidential artifact reads and direct writes at the DB layer, while full council + watcher flows succeed as db8_app', async () => {
    // 1. Initialize council room through the app running on non-superuser db8_app pool
    const initRes = await request(app)
      .post('/rpc/council.init')
      .send({
        topic: 'RLS Enforcement Verification Council',
        research_question: 'Does Postgres enforce blind submission confidentiality for db8_app?',
        participants: [
          { anon_name: 'james', display_name: 'James', role: 'judge' },
          { anon_name: 'local_mod', display_name: 'Local Moderator', role: 'moderator' },
          { anon_name: 'alice', display_name: 'Alice', role: 'debater' },
          { anon_name: 'bob', display_name: 'Bob', role: 'debater' }
        ],
        submit_minutes: 30,
        continue_vote_seconds: 300,
        max_rounds: 3,
        require_auth: true,
        client_nonce: `rls-init-${crypto.randomUUID()}`
      });
    expect(initRes.status).toBe(200);
    const roomId = initRes.body.room_id;
    const round0Id = initRes.body.round.round_id;
    createdRooms.push(roomId);

    const byName = Object.fromEntries(initRes.body.participants.map((p) => [p.anon_name, p]));

    // 2. Freeze research packet as moderator
    const freezeRes = await request(app)
      .post('/rpc/council.packet.freeze')
      .set('Authorization', `Bearer ${byName.local_mod.token}`)
      .send({
        room_id: roomId,
        research_question: 'Does Postgres enforce blind submission confidentiality for db8_app?',
        packet_text: '# Common Packet\n\nVerify database-layer RLS under db8_app.',
        source_revisions: [{ source: 'db8', revision: 'rls-test' }]
      });
    expect(freezeRes.status).toBe(200);

    // 3. Alice submits a confidential Round 0 proposal
    const secretMarker = 'ALICE_TOP_SECRET_UNPUBLISHED_TOKEN_9911';
    const subAlice = await request(app)
      .post('/rpc/council.submit')
      .set('Authorization', `Bearer ${byName.alice.token}`)
      .send({
        room_id: roomId,
        round_id: round0Id,
        author_id: byName.alice.participant_id,
        submission_kind: 'proposal',
        content: `Alice independent proposal containing ${secretMarker}.`,
        claims: [sampleClaim('c_alice')],
        citations: [{ url: 'https://example.com/alice-rls' }],
        structured_body: sampleProposal(secretMarker),
        client_nonce: `rls-alice-${crypto.randomUUID()}`
      });
    expect(subAlice.status).toBe(200);
    const aliceSubId = subAlice.body.submission_id;
    const aliceArtifactId = subAlice.body.artifact_id;
    expect(subAlice.body.archival_status).toBe('staged_confidential');

    // 4. DIRECT SQL RLS PROOF: db8_app CANNOT read Alice's unpublished submission or staged artifact
    //    when db8.participant_id is unset or set to Bob!
    const directUnsetSub = await appPool.query(
      'SELECT id, content FROM submissions WHERE id = $1::uuid',
      [aliceSubId]
    );
    expect(directUnsetSub.rows).toHaveLength(0);

    const directViewSub = await appPool.query(
      'SELECT id, content FROM submissions_view WHERE id = $1::uuid',
      [aliceSubId]
    );
    expect(directViewSub.rows).toHaveLength(0);

    const directFlagsViewSub = await appPool.query(
      'SELECT id, content FROM submissions_with_flags_view WHERE id = $1::uuid',
      [aliceSubId]
    );
    expect(directFlagsViewSub.rows).toHaveLength(0);

    const directUnsetArt = await appPool.query(
      'SELECT id, raw_content FROM council_artifacts WHERE id = $1::uuid',
      [aliceArtifactId]
    );
    expect(directUnsetArt.rows).toHaveLength(0);

    // With db8.participant_id set to Bob: still 0 rows!
    const bobClient = await appPool.connect();
    try {
      await bobClient.query('BEGIN');
      await bobClient.query("SELECT set_config('db8.participant_id', $1, true)", [
        byName.bob.participant_id
      ]);
      const bobSub = await bobClient.query('SELECT id FROM submissions WHERE id = $1::uuid', [
        aliceSubId
      ]);
      expect(bobSub.rows).toHaveLength(0);
      const bobArt = await bobClient.query('SELECT id FROM council_artifacts WHERE id = $1::uuid', [
        aliceArtifactId
      ]);
      expect(bobArt.rows).toHaveLength(0);
      await bobClient.query('COMMIT');
    } finally {
      bobClient.release();
    }

    // With db8.participant_id set to Alice: Alice CAN read her own submission & artifact!
    const aliceClient = await appPool.connect();
    try {
      await aliceClient.query('BEGIN');
      await aliceClient.query("SELECT set_config('db8.participant_id', $1, true)", [
        byName.alice.participant_id
      ]);
      const aliceOwnSub = await aliceClient.query(
        'SELECT id, content FROM submissions WHERE id = $1::uuid',
        [aliceSubId]
      );
      expect(aliceOwnSub.rows).toHaveLength(1);
      expect(aliceOwnSub.rows[0].content).toContain(secretMarker);
      const aliceOwnArt = await aliceClient.query(
        'SELECT id, raw_content FROM council_artifacts WHERE id = $1::uuid',
        [aliceArtifactId]
      );
      expect(aliceOwnArt.rows).toHaveLength(1);
      expect(aliceOwnArt.rows[0].raw_content).toContain(secretMarker);
      await aliceClient.query('COMMIT');
    } finally {
      aliceClient.release();
    }

    // 5. DIRECT SQL WRITE DENIAL PROOF: db8_app cannot mutate submissions or council_artifacts directly
    await expect(
      appPool.query("UPDATE submissions SET content = 'tampered' WHERE id = $1::uuid", [aliceSubId])
    ).rejects.toThrow(/permission denied|row-level security/i);

    await expect(
      appPool.query('DELETE FROM council_artifacts WHERE id = $1::uuid', [aliceArtifactId])
    ).rejects.toThrow(/permission denied|row-level security/i);

    // 6. HTTP layer under db8_app: Bob denied (403), Alice allowed (200), council.state hides secret
    const bobGet = await request(app)
      .get(`/rpc/submission.get?room_id=${roomId}&submission_id=${aliceSubId}`)
      .set('Authorization', `Bearer ${byName.bob.token}`);
    expect(bobGet.status).toBe(403);
    expect(bobGet.body.error).toBe('unpublished_submission_denied');

    const aliceGet = await request(app)
      .get(`/rpc/submission.get?room_id=${roomId}&submission_id=${aliceSubId}`)
      .set('Authorization', `Bearer ${byName.alice.token}`);
    expect(aliceGet.status).toBe(200);
    expect(aliceGet.body.submission.content).toContain(secretMarker);

    const stateBefore = await request(app)
      .get(`/rpc/council.state?room_id=${roomId}`)
      .set('Authorization', `Bearer ${byName.local_mod.token}`);
    expect(stateBefore.status).toBe(200);
    expect(JSON.stringify(stateBefore.body)).not.toContain(secretMarker);
    const aliceStateRow = stateBefore.body.participants.find((p) => p.anon_name === 'alice');
    expect(aliceStateRow.current_round_submitted).toBe(true);

    // 7. Bob submits -> moderator publishes simultaneously under db8_app
    const subBob = await request(app)
      .post('/rpc/council.submit')
      .set('Authorization', `Bearer ${byName.bob.token}`)
      .send({
        room_id: roomId,
        round_id: round0Id,
        author_id: byName.bob.participant_id,
        submission_kind: 'proposal',
        content: 'Bob independent proposal.',
        claims: [sampleClaim('c_bob', 'least_privilege')],
        citations: [{ url: 'https://example.com/bob-rls' }],
        structured_body: sampleProposal('BOB_PUBLIC_AFTER_PUBLISH'),
        client_nonce: `rls-bob-${crypto.randomUUID()}`
      });
    expect(subBob.status).toBe(200);

    const pubRes = await request(app)
      .post('/rpc/council.publish')
      .set('Authorization', `Bearer ${byName.local_mod.token}`)
      .send({ room_id: roomId, round_id: round0Id });
    expect(pubRes.status).toBe(200);
    expect(pubRes.body.published_count).toBe(2);

    // After publish, db8_app RLS allows reading both submissions & released artifacts!
    const postPubSub = await appPool.query(
      'SELECT id, content FROM submissions WHERE round_id = $1::uuid ORDER BY id',
      [round0Id]
    );
    expect(postPubSub.rows).toHaveLength(2);

    const syncRes = await request(app)
      .get(`/rpc/council.artifacts?room_id=${roomId}`)
      .set('Authorization', `Bearer ${byName.local_mod.token}`);
    expect(syncRes.status).toBe(200);
    const releasedAliceArt = syncRes.body.artifacts.find((a) => a.id === aliceArtifactId);
    expect(releasedAliceArt).toBeTruthy();
    expect(releasedAliceArt.archival_status).toBe('pending');
    expect(releasedAliceArt.raw_content).toContain(secretMarker);

    // 8. Watcher tick succeeds cleanly under non-superuser db8_app and signs the round journal!
    await runTick(appPool);
    const journalRes = await appPool.query(
      'SELECT room_id, round_idx, hash FROM journals WHERE room_id = $1::uuid AND round_idx = 0',
      [roomId]
    );
    expect(journalRes.rows).toHaveLength(1);
    expect(journalRes.rows[0].hash).toMatch(/^[0-9a-f]{64}$/);

    // 9. Judge final_adoption closes round to 'final' and submissions remain readable under RLS!
    const decideRes = await request(app)
      .post('/rpc/council.decide')
      .set('Authorization', `Bearer ${byName.james.token}`)
      .send({
        room_id: roomId,
        round_id: round0Id,
        judge_id: byName.james.participant_id,
        decision_kind: 'final_adoption',
        summary: 'Adopt DB-enforced RLS architecture',
        ruling: 'Verified non-superuser db8_app enforces RLS directly in PostgreSQL.',
        client_nonce: `rls-decide-${crypto.randomUUID()}`
      });
    expect(decideRes.status).toBe(200);

    const finalSubs = await appPool.query('SELECT id FROM submissions WHERE round_id = $1::uuid', [
      round0Id
    ]);
    expect(finalSubs.rows).toHaveLength(2);
  });
});
