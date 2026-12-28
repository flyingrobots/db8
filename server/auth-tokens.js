import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';

/**
 * Ed25519 (EdDSA) JWT minting and verification using db8's persistent signing keypair.
 * Zero external dependencies: uses Node's built-in node:crypto Ed25519 primitives.
 */

function b64urlEncode(bufOrStr) {
  return Buffer.from(bufOrStr).toString('base64url');
}

function b64urlDecodeJson(segment) {
  if (typeof segment !== 'string' || segment.length === 0) return null;
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function mintAuthToken(
  { room_id, participant_id, role = 'debater', ttlSec = 3600 },
  signingKeys
) {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + ttlSec;
  const header = b64urlEncode(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }));
  const payload = b64urlEncode(
    JSON.stringify({
      iss: 'db8',
      aud: 'db8',
      room_id,
      participant_id,
      role,
      iat: now,
      exp
    })
  );
  const signingInput = `${header}.${payload}`;
  const privateKey = crypto.createPrivateKey(signingKeys.privateKeyPem);
  const sig = crypto.sign(null, Buffer.from(signingInput, 'utf8'), privateKey);
  return {
    jwt: `${signingInput}.${sig.toString('base64url')}`,
    expires_at: exp
  };
}

export function verifyAuthToken(
  token,
  signingKeys,
  { nowSec = Math.floor(Date.now() / 1000) } = {}
) {
  if (typeof token !== 'string') return { ok: false, error: 'invalid_token' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, error: 'invalid_token' };
  const [headerB64, payloadB64, sigB64] = parts;
  const header = b64urlDecodeJson(headerB64);
  const payload = b64urlDecodeJson(payloadB64);
  if (!header || !payload || header.alg !== 'EdDSA' || header.typ !== 'JWT') {
    return { ok: false, error: 'invalid_token' };
  }
  if (typeof payload.room_id !== 'string' || typeof payload.participant_id !== 'string') {
    return { ok: false, error: 'invalid_token' };
  }
  let sig;
  try {
    sig = Buffer.from(sigB64, 'base64url');
  } catch {
    return { ok: false, error: 'invalid_token' };
  }
  if (sig.length !== 64) return { ok: false, error: 'invalid_token' };

  const publicKey = crypto.createPublicKey(signingKeys.publicKeyPem);
  const valid = crypto.verify(
    null,
    Buffer.from(`${headerB64}.${payloadB64}`, 'utf8'),
    publicKey,
    sig
  );
  if (!valid) return { ok: false, error: 'invalid_token' };

  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    return { ok: false, error: 'token_expired' };
  }
  return { ok: true, claims: payload };
}

/**
 * Express middleware that verifies Authorization: Bearer <jwt> whenever present.
 * Invalid/forged tokens ALWAYS fail with 401.
 * Missing tokens fail with 401 only when enforceAuth() is true.
 */
export function createAuthMiddleware({ signingKeys, enforceAuth = () => false }) {
  return function authMiddleware(req, res, next) {
    const raw = req.headers?.authorization;
    if (!raw) {
      req.auth = null;
      if (enforceAuth(req)) {
        return res.status(401).json({ ok: false, error: 'authentication_required' });
      }
      return next();
    }
    const match = /^Bearer\s+(\S+)$/i.exec(String(raw).trim());
    if (!match) {
      return res.status(401).json({ ok: false, error: 'invalid_token' });
    }
    const result = verifyAuthToken(match[1], signingKeys);
    if (!result.ok) {
      return res.status(401).json({ ok: false, error: result.error });
    }
    req.auth = result.claims;
    return next();
  };
}

/**
 * If the caller presented an authenticated Bearer token, verify that the claimed
 * room_id and participant_id match the verified token claims.
 */
export function assertActorMatches(req, res, { roomId, participantId } = {}) {
  if (!req.auth) return true;
  if (roomId && req.auth.room_id !== roomId) {
    res.status(403).json({ ok: false, error: 'actor_mismatch' });
    return false;
  }
  if (participantId && req.auth.participant_id !== participantId) {
    res.status(403).json({ ok: false, error: 'actor_mismatch' });
    return false;
  }
  return true;
}
