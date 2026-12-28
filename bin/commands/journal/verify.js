import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import { canonicalizeJCS, canonicalizeSorted, sha256Hex } from '../../../server/utils.js';

async function resolvePinnedPubKeyB64(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Support PEM file path, inline PEM, or base64 DER SPKI
  let content = trimmed;
  if (!trimmed.includes('BEGIN PUBLIC KEY')) {
    try {
      const fromFile = await fs.readFile(trimmed, 'utf8');
      if (fromFile.includes('BEGIN PUBLIC KEY')) content = fromFile;
    } catch {
      // Not a file path; treat as base64 DER SPKI below.
    }
  }
  if (content.includes('BEGIN PUBLIC KEY')) {
    const key = crypto.createPublicKey(content);
    return Buffer.from(key.export({ format: 'der', type: 'spki' })).toString('base64');
  }
  // Validate base64 DER SPKI
  const der = Buffer.from(content, 'base64');
  const key = crypto.createPublicKey({ format: 'der', type: 'spki', key: der });
  return Buffer.from(key.export({ format: 'der', type: 'spki' })).toString('base64');
}

export async function run(args, context) {
  const { printerr, print, apiUrl, session, EXIT } = context;
  const roomId = args.room || process.env.DB8_ROOM_ID || session.room_id;
  const wantHistory = Boolean(args.history);

  let pinnedPubKeyB64 = null;
  const rawPubKey = args.pubkey || process.env.DB8_JOURNAL_PUBKEY || null;
  if (rawPubKey) {
    try {
      pinnedPubKeyB64 = await resolvePinnedPubKeyB64(String(rawPubKey));
    } catch (err) {
      printerr(`invalid --pubkey: ${err?.message || String(err)}`);
      return EXIT.VALIDATION;
    }
  }

  async function verifyOne(j) {
    try {
      if (!j || typeof j !== 'object' || !j.core || !j.hash || !j.signature) {
        return { ok: false, reason: 'missing_journal_fields' };
      }
      // 1. Bind core to hash BEFORE verifying the signature (#209)
      const canonMode = String(j.signature.canonical || 'jcs').toLowerCase();
      const canonFn = canonMode === 'sorted' ? canonicalizeSorted : canonicalizeJCS;
      const recomputedHash = sha256Hex(canonFn(j.core));
      if (recomputedHash !== j.hash) {
        return {
          ok: false,
          reason: `core_hash_mismatch: expected ${j.hash}, recomputed ${recomputedHash}`
        };
      }

      // 2. Enforce pinned trust anchor when provided (#209)
      if (pinnedPubKeyB64 && j.signature.public_key_b64 !== pinnedPubKeyB64) {
        return { ok: false, reason: 'pinned_pubkey_mismatch' };
      }

      // 3. Verify Ed25519 signature over hash
      const pubDer = Buffer.from(j.signature.public_key_b64, 'base64');
      const pubKey = crypto.createPublicKey({ format: 'der', type: 'spki', key: pubDer });
      const ok = crypto.verify(
        null,
        Buffer.from(j.hash, 'hex'),
        pubKey,
        Buffer.from(j.signature.sig_b64, 'base64')
      );
      return ok ? { ok: true } : { ok: false, reason: 'invalid_ed25519_signature' };
    } catch (err) {
      return { ok: false, reason: `verification_error: ${err?.message || String(err)}` };
    }
  }

  try {
    const base = apiUrl.replace(/\/$/, '');
    if (wantHistory) {
      const res = await fetch(`${base}/journal/history?room_id=${encodeURIComponent(roomId)}`);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        printerr(body?.error || `Server error ${res.status}`);
        return EXIT.NETWORK;
      }
      const items = Array.isArray(body.journals) ? body.journals : [];
      const failures = [];
      for (let i = 0; i < items.length; i++) {
        const j = items[i];
        const check = await verifyOne(j);
        if (!check.ok) failures.push({ index: i, reason: check.reason });
        if (i > 0) {
          const prev = items[i - 1];
          const prevHash = (j.core && j.core.prev_hash) || null;
          if (prevHash !== prev.hash) {
            failures.push({
              index: i,
              reason: `prev_hash_mismatch: expected ${prev.hash}, got ${prevHash}`
            });
          }
        }
      }
      const allOk = failures.length === 0;
      if (args.json) {
        print(JSON.stringify({ ok: allOk, count: items.length, ...(allOk ? {} : { failures }) }));
      } else if (allOk) {
        print('ok');
      } else {
        printerr(`fail: ${failures.map((f) => `[${f.index}] ${f.reason}`).join('; ')}`);
        print('fail');
      }
      return allOk ? EXIT.OK : EXIT.VALIDATION;
    }
    // Single latest
    const res = await fetch(`${base}/journal?room_id=${encodeURIComponent(roomId)}`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      printerr(body?.error || `Server error ${res.status}`);
      return EXIT.NETWORK;
    }
    const check = await verifyOne(body.journal);
    if (args.json) {
      print(JSON.stringify({ ok: check.ok, ...(check.ok ? {} : { reason: check.reason }) }));
    } else if (check.ok) {
      print('ok');
    } else {
      printerr(`fail: ${check.reason}`);
      print('fail');
    }
    return check.ok ? EXIT.OK : EXIT.VALIDATION;
  } catch (e) {
    printerr(e?.message || String(e));
    return EXIT.NETWORK;
  }
}
