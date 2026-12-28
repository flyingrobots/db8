import { execFile as _execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { sha256Hex } from '../utils.js';

const execFileP = promisify(_execFile);

export const DEFAULT_READER_SCRIPT =
  process.env.DB8_READER_SCRIPT || '/Users/j/.gemini/skills/reader/scripts/reader.py';

export async function defaultReaderRunner(
  args,
  {
    pythonBin = process.env.PYTHON_BIN || 'python3',
    readerScript = DEFAULT_READER_SCRIPT,
    readerRoot = process.env.READER_ROOT || null,
    timeoutMs = 30_000
  } = {}
) {
  const fullArgs = [readerScript];
  if (readerRoot) fullArgs.push('--root', readerRoot);
  fullArgs.push(...args);
  try {
    const { stdout, stderr } = await execFileP(pythonBin, fullArgs, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024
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
 * Map arbitrary council provenance metadata onto Reader's strict Provenance schema
 * (extra fields are forbidden by Reader's strict validator).
 */
export function buildReaderProvenance(artifact) {
  const p =
    artifact.provenance && typeof artifact.provenance === 'object' ? artifact.provenance : {};
  const today = new Date().toISOString().slice(0, 10);
  const out = {
    project: String(p.project || 'db8-council').slice(0, 1000),
    source: String(
      p.source ||
        `db8://room/${artifact.room_id}/round/${artifact.round_idx}/${artifact.artifact_kind}/rev/${artifact.revision}/sha256/${artifact.content_sha256}`
    ).slice(0, 4000),
    report_date: String(p.report_date || today).slice(0, 100)
  };
  if (p.author) out.author = String(p.author).slice(0, 1000);
  if (p.commit) out.commit = String(p.commit).slice(0, 100);
  return out;
}

/**
 * Deliver one council artifact to Reader's inbox AND verify its exact receipt UUID
 * reports integrity: intact. Never files into the library; never marks verified
 * without verified receipt evidence.
 */
export async function archiveAndVerifyArtifact({
  artifact,
  apiFetch,
  stagingDir,
  runReader = defaultReaderRunner,
  readerOpts = {}
}) {
  // Confidentiality guard: never upload staged confidential artifacts
  if (artifact.archival_status === 'staged_confidential') {
    return {
      ok: false,
      artifact_id: artifact.id,
      archival_status: 'staged_confidential',
      error: 'confidential_artifact_not_publishable'
    };
  }

  // Verify original bytes match recorded SHA-256 digest before touching Reader
  const rawContent = String(artifact.raw_content ?? '');
  const actualSha = sha256Hex(rawContent);
  if (actualSha !== artifact.content_sha256) {
    const msg = `local_digest_mismatch: expected ${artifact.content_sha256}, computed ${actualSha}`;
    await apiFetch('/rpc/council.artifact.record', {
      room_id: artifact.room_id,
      artifact_id: artifact.id,
      archival_status: 'mismatch',
      last_error: msg
    });
    return { ok: false, artifact_id: artifact.id, archival_status: 'mismatch', error: msg };
  }

  const baseDir = stagingDir || path.join(os.tmpdir(), 'db8-reader-staging');
  const artDir = path.join(baseDir, `room-${artifact.room_id}`, artifact.id);
  await fs.mkdir(artDir, { recursive: true });

  const safeFilename = path.basename(artifact.filename || `${artifact.artifact_kind}.md`);
  const docPath = path.join(artDir, safeFilename);
  await fs.writeFile(docPath, rawContent, 'utf8');

  let receiptUuid = artifact.reader_receipt_uuid || null;

  // Step 1-4: Deliver to Reader inbox unless already uploaded_unverified with a receipt UUID
  if (
    !receiptUuid ||
    artifact.archival_status === 'pending' ||
    artifact.archival_status === 'failed'
  ) {
    const requestPayload = {
      request_id: artifact.reader_request_id,
      title: artifact.title,
      filename: safeFilename,
      document_path: docPath,
      provenance: buildReaderProvenance(artifact)
    };
    const reqPath = path.join(artDir, 'reader-request.json');
    await fs.writeFile(reqPath, JSON.stringify(requestPayload, null, 2), 'utf8');

    const ingestRes = await runReader(['ingest', reqPath], readerOpts);
    const ingestJson = parseJsonSafe(ingestRes.stdout);

    if (!ingestRes.ok || !ingestJson || typeof ingestJson.id !== 'string') {
      const errMsg =
        ingestRes.stderr.trim() ||
        ingestJson?.error ||
        `reader ingest failed (exit ${ingestRes.code})`;
      await apiFetch('/rpc/council.artifact.record', {
        room_id: artifact.room_id,
        artifact_id: artifact.id,
        archival_status: 'failed',
        last_error: errMsg
      });
      return {
        ok: false,
        artifact_id: artifact.id,
        archival_status: 'failed',
        reader_request_id: artifact.reader_request_id,
        error: errMsg
      };
    }

    receiptUuid = ingestJson.id;

    // Persist uploaded_unverified immediately so an interruption before status check
    // NEVER leaves the artifact marked verified.
    await apiFetch('/rpc/council.artifact.record', {
      room_id: artifact.room_id,
      artifact_id: artifact.id,
      archival_status: 'uploaded_unverified',
      reader_receipt_uuid: receiptUuid,
      reader_document_path: ingestJson.document_path || undefined
    });
  }

  // Step 5: Independently query Reader status for that exact receipt UUID
  const statusRes = await runReader(['status', receiptUuid], readerOpts);
  const statusJson = parseJsonSafe(statusRes.stdout);

  if (!statusRes.ok || !statusJson) {
    const errMsg = statusRes.stderr.trim() || `reader status check failed (exit ${statusRes.code})`;
    await apiFetch('/rpc/council.artifact.record', {
      room_id: artifact.room_id,
      artifact_id: artifact.id,
      archival_status: 'uploaded_unverified',
      reader_receipt_uuid: receiptUuid,
      last_error: errMsg
    });
    return {
      ok: false,
      artifact_id: artifact.id,
      archival_status: 'uploaded_unverified',
      reader_receipt_uuid: receiptUuid,
      error: errMsg
    };
  }

  // Reject receipt UUID mismatch!
  if (statusJson.id !== receiptUuid) {
    const errMsg = `receipt_uuid_mismatch: expected ${receiptUuid}, status returned ${statusJson.id}`;
    await apiFetch('/rpc/council.artifact.record', {
      room_id: artifact.room_id,
      artifact_id: artifact.id,
      archival_status: 'mismatch',
      last_error: errMsg,
      verification_evidence: statusJson
    });
    return {
      ok: false,
      artifact_id: artifact.id,
      archival_status: 'mismatch',
      error: errMsg
    };
  }

  // Reject anything other than integrity: intact and awaiting_filing|filed
  const validStatus = statusJson.status === 'awaiting_filing' || statusJson.status === 'filed';
  if (statusJson.integrity !== 'intact' || !validStatus) {
    const errMsg = `verification_rejected: status=${statusJson.status}, integrity=${statusJson.integrity}`;
    await apiFetch('/rpc/council.artifact.record', {
      room_id: artifact.room_id,
      artifact_id: artifact.id,
      archival_status:
        statusJson.integrity === 'needs_attention' ? 'mismatch' : 'uploaded_unverified',
      reader_receipt_uuid: receiptUuid,
      integrity_status: String(statusJson.integrity || 'unknown'),
      verification_evidence: statusJson,
      last_error: errMsg
    });
    return {
      ok: false,
      artifact_id: artifact.id,
      archival_status:
        statusJson.integrity === 'needs_attention' ? 'mismatch' : 'uploaded_unverified',
      reader_receipt_uuid: receiptUuid,
      error: errMsg
    };
  }

  // Step 6: Persist verified receipt evidence in Postgres
  await apiFetch('/rpc/council.artifact.record', {
    room_id: artifact.room_id,
    artifact_id: artifact.id,
    archival_status: 'verified',
    reader_receipt_uuid: receiptUuid,
    reader_document_path: statusJson.document_path || undefined,
    integrity_status: 'intact',
    verification_evidence: statusJson
  });

  return {
    ok: true,
    artifact_id: artifact.id,
    archival_status: 'verified',
    integrity_status: 'intact',
    reader_receipt_uuid: receiptUuid,
    reader_document_path: statusJson.document_path || null
  };
}

/**
 * Sync all pending/failed/unverified non-confidential artifacts for a room to Reader inbox.
 */
export async function syncRoomArtifacts({
  apiFetch,
  roomId,
  stagingDir,
  runReader = defaultReaderRunner,
  readerOpts = {}
}) {
  const listRes = await apiFetch(
    `/rpc/council.artifacts?room_id=${encodeURIComponent(roomId)}`,
    null
  );
  const artifacts = Array.isArray(listRes?.artifacts) ? listRes.artifacts : [];
  const results = [];
  for (const artifact of artifacts) {
    const res = await archiveAndVerifyArtifact({
      artifact,
      apiFetch,
      stagingDir,
      runReader,
      readerOpts
    });
    results.push(res);
  }
  const allOk = results.every((r) => r.ok);
  return {
    ok: allOk,
    total: results.length,
    verified: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results
  };
}
