/**
 * Universal Zero-Dependency E2EE & Challenge-Response Auth Module
 *
 * Runs identically in Node.js (v20+), Bun, Desktop Browsers, and Android WebView
 * via standard WebCrypto (`globalThis.crypto.subtle`):
 *
 *   1. Challenge-Response Relay Auth (HMAC-SHA256):
 *      - Relay sends a 32-byte random nonce on upgrade (`auth_challenge`).
 *      - Clients prove possession of the fleet token without ever sending
 *        the plaintext token in URLs, headers, or WebSocket frames.
 *
 *   2. End-to-End Encryption (ECDH P-256 + PSK-bound HKDF-SHA256 + AES-256-GCM):
 *      - Ephemeral ECDH P-256 per connection provides Perfect Forward Secrecy.
 *      - Peer public keys are authenticated with HMAC-SHA256(e2eeSecret) and
 *        mixed into HKDF, preventing MITM even by a compromised Relay server.
 *      - Every tunneled HTTP/SSE/WS payload is wrapped in an opaque `e2ee`
 *        envelope with directional keys, AAD binding, and monotonic sequence
 *        numbers for replay protection.
 *      - Optional fleet metadata encryption protects daemon telemetry and
 *        direct LAN/Tailscale candidates from passive observers.
 */

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const E2EE_SUITE = 'p256-hkdf-aes256gcm-v1';

export function toBase64(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export function fromBase64(b64) {
  const binary = atob(String(b64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function toBase64Url(input) {
  return toBase64(input).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(b64u) {
  const s = String(b64u || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  return fromBase64(s + pad);
}

export function randomBase64Url(byteLen = 32) {
  const buf = new Uint8Array(byteLen);
  globalThis.crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

export function constantTimeEqual(a, b) {
  const ba = typeof a === 'string' ? encoder.encode(a) : new Uint8Array(a);
  const bb = typeof b === 'string' ? encoder.encode(b) : new Uint8Array(b);
  if (ba.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i];
  return diff === 0;
}

async function hmacSha256(secret, message) {
  const key = await subtle.importKey(
    'raw',
    encoder.encode(String(secret || '')),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await subtle.sign('HMAC', key, encoder.encode(String(message)));
  return new Uint8Array(sig);
}

/**
 * Challenge-response proof for Relay WebSocket admission (no plaintext token on wire).
 */
export async function computeAuthProof(secret, { nonce, role, fleet, name }) {
  const sig = await hmacSha256(
    secret,
    `agy-relay-auth-v1|${nonce}|${role}|${fleet}|${name}`,
  );
  return toBase64Url(sig);
}

export async function verifyAuthProof(secret, params, providedProof) {
  if (!providedProof || typeof providedProof !== 'string') return false;
  const expected = await computeAuthProof(secret, params);
  return constantTimeEqual(expected, providedProof);
}

/**
 * Ephemeral ECDH P-256 keypair for a single Daemon or Hub session.
 */
export async function generateEphemeralKeyPair() {
  const pair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const rawPub = await subtle.exportKey('raw', pair.publicKey);
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    pubB64: toBase64Url(new Uint8Array(rawPub)),
  };
}

/**
 * Authenticates an ephemeral public key using the shared E2EE secret (anti-MITM).
 */
export async function signEphemeralPub(secret, role, { fleet, peerId, pubB64 }) {
  const sig = await hmacSha256(
    secret,
    `agy-e2ee-${role}-v1|${fleet}|${peerId}|${pubB64}`,
  );
  return toBase64Url(sig);
}

export async function verifyEphemeralPub(secret, role, { fleet, peerId, pubB64 }, providedAuth) {
  if (!providedAuth || typeof providedAuth !== 'string') return false;
  const expected = await signEphemeralPub(secret, role, { fleet, peerId, pubB64 });
  return constantTimeEqual(expected, providedAuth);
}

/**
 * Derives directional AES-256-GCM session keys via ECDH P-256 + PSK-bound HKDF-SHA256.
 */
export async function deriveE2EESession({
  secret,
  myPrivateKey,
  peerPubB64,
  hubPubB64,
  daemonPubB64,
  fleet,
  hubId,
  nodeId,
}) {
  const peerPubBytes = fromBase64Url(peerPubB64);
  const peerPublicKey = await subtle.importKey(
    'raw',
    peerPubBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );

  const ecdhBits = new Uint8Array(
    await subtle.deriveBits({ name: 'ECDH', public: peerPublicKey }, myPrivateKey, 256),
  );
  const pskBind = await hmacSha256(
    secret,
    `agy-e2ee-psk-v1|${fleet}|${hubPubB64}|${daemonPubB64}`,
  );

  const ikm = new Uint8Array(ecdhBits.length + pskBind.length);
  ikm.set(ecdhBits, 0);
  ikm.set(pskBind, ecdhBits.length);

  const hkdfKey = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  const salt = encoder.encode(`agy-e2ee-salt-v1|${fleet}`);

  const h2dKey = await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt,
      info: encoder.encode(`agy-e2ee-v1|h2d|${hubId}|${nodeId}`),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );

  const d2hKey = await subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt,
      info: encoder.encode(`agy-e2ee-v1|d2h|${hubId}|${nodeId}`),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );

  return {
    hubId,
    nodeId,
    hubPubB64,
    daemonPubB64,
    h2dKey,
    d2hKey,
    txSeq: 0,
    rxSeq: 0,
    announcedPub: false,
    sendChain: Promise.resolve(),
    recvChain: Promise.resolve(),
  };
}

/**
 * Encrypts one inner protocol message (relay_req / res_* / ws_*) using AES-256-GCM.
 */
export async function encryptEnvelope(session, direction, payloadObj) {
  const key = direction === 'h2d' ? session.h2dKey : session.d2hKey;
  const seq = ++session.txSeq;
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv.subarray(0, 8));
  const dv = new DataView(iv.buffer);
  dv.setUint32(8, seq >>> 0, false);

  const aad = encoder.encode(
    `agy-e2ee-v1|${direction}|${session.hubId}|${session.nodeId}|${seq}`,
  );
  const plaintext = encoder.encode(JSON.stringify(payloadObj));
  const ctBuf = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    plaintext,
  );

  return {
    seq,
    iv: toBase64Url(iv),
    ct: toBase64(new Uint8Array(ctBuf)),
  };
}

/**
 * Decrypts and replay-checks one incoming E2EE envelope using AES-256-GCM.
 */
export async function decryptEnvelope(session, direction, envelope) {
  const { seq, iv: ivB64u, ct: ctB64 } = envelope || {};
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq <= session.rxSeq) {
    throw new Error(`E2EE replay or out-of-order frame (seq=${seq}, last=${session.rxSeq})`);
  }

  const key = direction === 'h2d' ? session.h2dKey : session.d2hKey;
  const iv = fromBase64Url(ivB64u);
  if (iv.length !== 12) throw new Error('Invalid E2EE IV length');
  const ct = fromBase64(ctB64);
  const aad = encoder.encode(
    `agy-e2ee-v1|${direction}|${session.hubId}|${session.nodeId}|${seq}`,
  );

  const ptBuf = await subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    ct,
  );
  session.rxSeq = seq;
  return JSON.parse(decoder.decode(ptBuf));
}

async function deriveMetadataKey(secret, fleet, nodeId) {
  const hkdfKey = await subtle.importKey(
    'raw',
    encoder.encode(String(secret || '')),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(`agy-e2ee-meta-salt-v1|${fleet}`),
      info: encoder.encode(`agy-e2ee-meta-v1|${nodeId}`),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Encrypts daemon telemetry & directCandidates so `fleet_peers` doesn't leak
 * hostname, workspace paths, OS details, or LAN/Tailscale IPs on the wire.
 */
export async function encryptMetadata(secret, fleet, nodeId, metadataObj) {
  const key = await deriveMetadataKey(secret, fleet, nodeId);
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const aad = encoder.encode(`agy-e2ee-meta-v1|${fleet}|${nodeId}`);
  const ctBuf = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    encoder.encode(JSON.stringify(metadataObj)),
  );
  return {
    iv: toBase64Url(iv),
    ct: toBase64(new Uint8Array(ctBuf)),
  };
}

export async function decryptMetadata(secret, fleet, nodeId, box) {
  if (!box?.iv || !box?.ct) return null;
  const key = await deriveMetadataKey(secret, fleet, nodeId);
  const iv = fromBase64Url(box.iv);
  const ct = fromBase64(box.ct);
  const aad = encoder.encode(`agy-e2ee-meta-v1|${fleet}|${nodeId}`);
  const ptBuf = await subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: aad },
    key,
    ct,
  );
  return JSON.parse(decoder.decode(ptBuf));
}
