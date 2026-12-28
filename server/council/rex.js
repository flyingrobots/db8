import { execFile as _execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../utils.js';

const execFileP = promisify(_execFile);

export async function defaultRexRunner(
  args,
  { rexBin = process.env.REX_BIN || 'rex', timeoutMs = 15_000 } = {}
) {
  try {
    const { stdout, stderr } = await execFileP(rexBin, args, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024
    });
    return { ok: true, code: 0, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (err) {
    return {
      ok: false,
      code: typeof err?.code === 'number' ? err.code : 1,
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || err?.message || String(err))
    };
  }
}

function parseJsonSafe(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Discover active Rex sessions and their terminal blocks (panes) using immutable IDs.
 */
export async function discoverRexSessions({ runCmd = defaultRexRunner } = {}) {
  const lsRes = await runCmd(['ls', '--json']);
  if (!lsRes.ok) {
    return { ok: false, error: 'rex_ls_failed', detail: lsRes.stderr.trim(), sessions: [] };
  }
  const lsData = parseJsonSafe(lsRes.stdout);
  const rawSessions = Array.isArray(lsData?.sessions) ? lsData.sessions : [];
  const sessions = [];

  for (const s of rawSessions) {
    const blocksRes = await runCmd(['block', 'ls', '-s', s.session_id, '--json']);
    const blocksData = blocksRes.ok ? parseJsonSafe(blocksRes.stdout) : null;
    const blocks = Array.isArray(blocksData?.blocks)
      ? blocksData.blocks.map((b) => ({
          block_id: b.block_id,
          window_id: b.window_id || null,
          label: b.label || null,
          flavor: b.flavor || null,
          placement: b.placement || null
        }))
      : [];
    sessions.push({
      session_id: s.session_id,
      label: s.label || null,
      blocks
    });
  }

  return { ok: true, sessions };
}

/**
 * Inspect an explicit participant Rex binding (immutable session_id + block_id).
 * Detects renamed sessions cleanly and reports disconnected/missing sessions or panes.
 */
export async function inspectRexBinding(
  { rex_session_id, rex_pane_id, rex_label },
  { runCmd = defaultRexRunner } = {}
) {
  if (!rex_session_id && !rex_pane_id) {
    return {
      ok: false,
      status: 'unbound',
      reason: 'Participant has no Rex session or pane bound.'
    };
  }

  let currentLabel = rex_label || null;
  let sessionId = rex_session_id || null;
  let windowId = null;

  if (rex_pane_id) {
    const inspectArgs = ['block', 'inspect'];
    if (sessionId) inspectArgs.push('-s', sessionId);
    inspectArgs.push(rex_pane_id, '--json');
    const bRes = await runCmd(inspectArgs);
    if (!bRes.ok) {
      return {
        ok: false,
        status: 'disconnected',
        reason: `Rex pane ${rex_pane_id} is not reachable: ${bRes.stderr.trim() || 'not found'}`
      };
    }
    const bData = parseJsonSafe(bRes.stdout);
    if (!bData?.block?.block_id) {
      return {
        ok: false,
        status: 'disconnected',
        reason: `Rex pane ${rex_pane_id} returned an unexpected inspect response.`
      };
    }
    sessionId = bData.session_id || sessionId;
    windowId = bData.block.window_id || null;
  }

  if (sessionId) {
    const sRes = await runCmd(['session', 'inspect', sessionId, '--json']);
    if (!sRes.ok) {
      return {
        ok: false,
        status: 'disconnected',
        reason: `Rex session ${sessionId} is not reachable: ${sRes.stderr.trim() || 'not found'}`
      };
    }
    const sData = parseJsonSafe(sRes.stdout);
    if (sData?.label) currentLabel = sData.label;
  }

  const renamed = Boolean(rex_label && currentLabel && rex_label !== currentLabel);
  return {
    ok: true,
    status: 'active',
    renamed,
    session_id: sessionId,
    window_id: windowId,
    block_id: rex_pane_id || null,
    current_label: currentLabel
  };
}

/**
 * Write durable, terminal-history-independent council bundle files for a room.
 * NEVER writes unpublished submissions from any submit-phase round.
 */
export async function writeCouncilBundle({ workDir, roomId, state, packetText }) {
  const dir = path.join(workDir, `room-${roomId}`);
  await fs.mkdir(dir, { recursive: true });
  const files = {};

  if (packetText) {
    const packetPath = path.join(dir, 'research-packet.md');
    await fs.writeFile(packetPath, packetText, 'utf8');
    files.packet = { path: packetPath, sha256: sha256Hex(packetText) };
  }

  // Only published/final transcripts ever exist in state.published_transcript
  const published = Array.isArray(state?.published_transcript) ? state.published_transcript : [];
  if (published.length > 0 && state?.current_round) {
    const idx = state.current_round.idx;
    const bundleJson = JSON.stringify(
      {
        room_id: roomId,
        topic: state.topic,
        round_idx: idx,
        published_at_unix: state.current_round.published_at_unix,
        missing_participants: state.current_round.missing_participants || [],
        fatal_flaws: state.fatal_flaws || [],
        submissions: published
      },
      null,
      2
    );
    const jsonPath = path.join(dir, `round-${idx}-published.json`);
    await fs.writeFile(jsonPath, bundleJson, 'utf8');
    files.published_json = { path: jsonPath, sha256: sha256Hex(bundleJson) };
  }

  return { dir, files };
}

/**
 * Send a concise structured notice to a specific Rex pane (never pasting raw
 * unpublished content or relying on terminal history as transport).
 */
export async function sendRexNotice(
  { sessionId, blockId, message, submitEnter = true },
  { runCmd = defaultRexRunner } = {}
) {
  if (!blockId) {
    return { ok: false, status: 'disconnected', error: 'missing_block_id' };
  }
  const sendArgs = ['send'];
  if (sessionId) sendArgs.push('-s', sessionId);
  sendArgs.push('-b', blockId, '--', message);
  const sendRes = await runCmd(sendArgs);
  if (!sendRes.ok) {
    const errText = sendRes.stderr.trim() || 'rex send failed';
    const disconnected = /not found|no such|closed|unknown block|unknown session/i.test(errText);
    return {
      ok: false,
      status: disconnected ? 'disconnected' : 'failed',
      error: errText
    };
  }
  if (submitEnter) {
    const keyArgs = ['send-key'];
    if (sessionId) keyArgs.push('-s', sessionId);
    keyArgs.push('-b', blockId, 'enter');
    const keyRes = await runCmd(keyArgs);
    if (!keyRes.ok) {
      return {
        ok: false,
        status: 'failed',
        error: keyRes.stderr.trim() || 'rex send-key enter failed'
      };
    }
  }
  return { ok: true, status: 'sent' };
}

/**
 * Dispatch an idempotent, structured phase notice to all bound debaters in a council.
 * Duplicate messages are suppressed via council_dispatches idempotency keys.
 * Disconnected/renamed panes are recorded explicitly in db8 Postgres state.
 */
export async function dispatchCouncilNotice({
  apiFetch,
  roomId,
  state,
  dispatchKind,
  workDir,
  packetText,
  runCmd = defaultRexRunner
}) {
  const current = state.current_round;
  if (!current) {
    return { ok: false, error: 'no_current_round', results: [] };
  }

  const bundle = await writeCouncilBundle({ workDir, roomId, state, packetText });
  const debaters = (state.participants || []).filter((p) => p.role === 'debater');
  const results = [];

  for (const p of debaters) {
    const idempotencyKey = `${roomId}:${current.round_id}:${p.participant_id}:${dispatchKind}`;
    const alreadySent = (state.dispatches || []).find(
      (d) =>
        d.idempotency_key === idempotencyKey && (d.status === 'sent' || d.status === 'acknowledged')
    );
    if (alreadySent) {
      results.push({
        participant_id: p.participant_id,
        anon_name: p.anon_name,
        skipped: true,
        reason: 'already_dispatched',
        status: alreadySent.status
      });
      continue;
    }

    if (!p.rex_pane_id && !p.rex_session_id) {
      results.push({
        participant_id: p.participant_id,
        anon_name: p.anon_name,
        skipped: true,
        reason: 'no_rex_binding',
        status: 'unbound'
      });
      continue;
    }

    const inspect = await inspectRexBinding(p, { runCmd });
    if (!inspect.ok) {
      await apiFetch('/rpc/council.dispatch.record', {
        room_id: roomId,
        round_id: current.round_id,
        participant_id: p.participant_id,
        dispatch_kind: dispatchKind,
        idempotency_key: idempotencyKey,
        rex_session_id: p.rex_session_id || undefined,
        rex_pane_id: p.rex_pane_id || undefined,
        status: 'disconnected',
        last_error: inspect.reason
      });
      results.push({
        participant_id: p.participant_id,
        anon_name: p.anon_name,
        ok: false,
        status: 'disconnected',
        reason: inspect.reason
      });
      continue;
    }

    if (inspect.renamed && inspect.current_label) {
      await apiFetch('/rpc/council.participant.bind', {
        room_id: roomId,
        participant_id: p.participant_id,
        rex_session_id: inspect.session_id || undefined,
        rex_window_id: inspect.window_id || undefined,
        rex_pane_id: inspect.block_id || undefined,
        rex_label: inspect.current_label,
        connection_status: 'active',
        status_reason: `Session label updated to ${inspect.current_label}`
      });
    }

    const fileRef = bundle.files.published_json?.path || bundle.files.packet?.path || bundle.dir;
    const deadlineIso = current.submit_deadline_unix
      ? new Date(current.submit_deadline_unix * 1000).toISOString()
      : 'none';
    const notice = `[DB8-COUNCIL kind=${dispatchKind} room=${roomId} round=${current.idx} round_id=${current.round_id} key=${idempotencyKey} deadline=${deadlineIso} bundle=${fileRef}] Inspect via: db8 council state --room ${roomId} --json ; acknowledge via: db8 council ack --room ${roomId} --key ${idempotencyKey}`;
    const payloadSha256 = sha256Hex(notice);

    const sendRes = await sendRexNotice(
      { sessionId: inspect.session_id, blockId: inspect.block_id, message: notice },
      { runCmd }
    );
    await apiFetch('/rpc/council.dispatch.record', {
      room_id: roomId,
      round_id: current.round_id,
      participant_id: p.participant_id,
      dispatch_kind: dispatchKind,
      idempotency_key: idempotencyKey,
      rex_session_id: inspect.session_id || undefined,
      rex_pane_id: inspect.block_id || undefined,
      payload_sha256: payloadSha256,
      status: sendRes.ok ? 'sent' : sendRes.status,
      ...(sendRes.ok ? {} : { last_error: sendRes.error })
    });

    results.push({
      participant_id: p.participant_id,
      anon_name: p.anon_name,
      ok: sendRes.ok,
      status: sendRes.ok ? 'sent' : sendRes.status,
      idempotency_key: idempotencyKey,
      ...(sendRes.ok ? {} : { error: sendRes.error })
    });
  }

  return { ok: true, bundle_dir: bundle.dir, results };
}
