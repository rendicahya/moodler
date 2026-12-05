// The QR code that starts an exam in Aegis carries the exam page's address encrypted, so students can't read where
// Aegis takes the questions from. Only Aegis can decrypt it: Moodler has Aegis's public key, and the private key is
// built into Aegis (never into this public repository).
//
// Scheme (ECIES): a one-time P-256 key pair; ECDH with Aegis's key; HKDF-SHA256 (salt "aegis-qr", info "v2") gives an
// AES-256-GCM key. The QR text is "AEGIS2:" + base32(one-time public key, compressed (33 bytes) | IV (12) |
// ciphertext + tag). Capital letters and digits fit a QR code's alphanumeric mode, which makes the code less dense.

export const AEGIS_PUBLIC_KEY = 'BODDBdhdQ0JgS6R0cQm-We8gU2CTGjV0Hn-RhaBM9yVgt3B1luzmshPwvp4DysvxT6AHdm1Z81pOMNbxDue6BN8';
export const QR_SCHEME = 'AEGIS2:';

const encode = (s) => new TextEncoder().encode(s);

export function toBase64Url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text) {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32 without padding. */
export function toBase32(bytes) {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function fromBase32(text) {
  const out = [];
  let bits = 0;
  let value = 0;
  for (const ch of text) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new Error('Not base32');
    value = ((value << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function aesKey(subtle, privateKey, publicKey, usage) {
  const shared = await subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  const hkdf = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: encode('aegis-qr'), info: encode('v2') }, hkdf, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

/** Encrypts `payload` (an object, sent as JSON) for Aegis. */
export async function encryptForAegis(payload, publicKey = AEGIS_PUBLIC_KEY) {
  const { subtle } = globalThis.crypto;
  const ec = { name: 'ECDH', namedCurve: 'P-256' };
  const recipient = await subtle.importKey('raw', fromBase64Url(publicKey), ec, false, []);
  const once = await subtle.generateKey(ec, true, ['deriveBits']);
  const key = await aesKey(subtle, once.privateKey, recipient, 'encrypt');
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv }, key, encode(JSON.stringify(payload))));
  const point = new Uint8Array(await subtle.exportKey('raw', once.publicKey));
  // Compressed: the sign of y, then x.
  const ephemeral = [2 + (point[64] & 1), ...point.slice(1, 33)];
  return QR_SCHEME + toBase32(new Uint8Array([...ephemeral, ...iv, ...sealed]));
}

/** Decrypts QR text with a private key given as a JWK. Aegis does this; here it is for the tests. */
export async function decryptForAegis(text, privateJwk) {
  const { subtle } = globalThis.crypto;
  const ec = { name: 'ECDH', namedCurve: 'P-256' };
  const bytes = fromBase32(text.slice(QR_SCHEME.length));
  const own = await subtle.importKey('jwk', privateJwk, ec, false, ['deriveBits']);
  const ephemeral = await subtle.importKey('raw', bytes.slice(0, 33), ec, false, []);
  const key = await aesKey(subtle, own, ephemeral, 'decrypt');
  const plain = await subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(33, 45) }, key, bytes.slice(45));
  return JSON.parse(new TextDecoder().decode(plain));
}

/** Aegis's shortest accepted supervisor password, and the PBKDF2 rounds used. */
export const QUIT_PASSWORD_MIN = 8;
export const QUIT_ITERATIONS = 100_000;

/**
 * The supervisor password as Aegis checks it: [iterations, salt, hash], salt and hash in base64url, the hash being
 * PBKDF2-HMAC-SHA256 (32 bytes). Leaving Aegis or going on after a violation needs this password.
 */
export async function quitPasswordProof(password, salt = globalThis.crypto.getRandomValues(new Uint8Array(16)), iterations = QUIT_ITERATIONS) {
  const { subtle } = globalThis.crypto;
  const key = await subtle.importKey('raw', encode(password), 'PBKDF2', false, ['deriveBits']);
  const hash = new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
  return [iterations, toBase64Url(salt), toBase64Url(hash)];
}

/**
 * An exam's key: in the QR code ("k"), which Aegis hands to the exam page, so the exam can only be started from the
 * code. 16 random bytes in base64url.
 */
export const newExamKey = () => toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(16)));

/** The SHA-256 of an exam key in lower-case hex: what the exam itself holds, and firestore.rules checks. */
export async function examKeyHash(examKey) {
  const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encode(examKey)));
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
}