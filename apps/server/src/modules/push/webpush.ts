import { createCipheriv, createECDH, createPrivateKey, createPublicKey, createSign, createVerify, hkdfSync, randomBytes, type KeyObject } from 'node:crypto';

/**
 * Web Push without a dependency (the `web-push` package is MPL-2.0): VAPID JWT (RFC 8292, ES256) and
 * aes128gcm payload encryption (RFC 8291 / RFC 8188). Pure functions over node:crypto.
 */

export const MAX_PLAINTEXT = 3993; // 4096-byte record - 16 tag - 1 delimiter - 86 header

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url');
export const fromB64u = (s: string) => Buffer.from(s, 'base64url');

export interface VapidKeys {
  /** Uncompressed P-256 public point (65 bytes), base64url. This is the `applicationServerKey`. */
  publicKey: string;
  /** Private scalar d (32 bytes), base64url. */
  privateKey: string;
}

export function generateVapidKeys(): VapidKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

/** Public key belonging to a private scalar (used to validate env-provided keys). */
export function publicKeyOf(privateKey: string): string {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(fromB64u(privateKey));
  return b64u(ecdh.getPublicKey());
}

function privateKeyObject(keys: VapidKeys): KeyObject {
  const pub = fromB64u(keys.publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID public key must be an uncompressed P-256 point');
  return createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: keys.privateKey }, format: 'jwk' });
}

export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const aud = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud, exp: nowSec + 12 * 3600, sub: subject })));
  const signer = createSign('SHA256');
  signer.update(`${header}.${claims}`);
  const sig = signer.sign({ key: privateKeyObject(keys), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${keys.publicKey}`;
}

/** Verify a VAPID JWT (tests, and so the implementation is checked against a second path). */
export function verifyVapidJwt(jwt: string, publicKey: string): { aud: string; exp: number; sub: string } | null {
  const [h, c, s] = jwt.split('.');
  if (!h || !c || !s) return null;
  const pub = fromB64u(publicKey);
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) }, format: 'jwk' });
  const v = createVerify('SHA256');
  v.update(`${h}.${c}`);
  return v.verify({ key, dsaEncoding: 'ieee-p1363' }, fromB64u(s)) ? JSON.parse(fromB64u(c).toString('utf8')) : null;
}

const hkdf = (salt: Buffer, ikm: Buffer, info: Buffer, len: number) => Buffer.from(hkdfSync('sha256', ikm, salt, info, len));

export interface EncryptOptions {
  /** Test hooks: fixed ephemeral key and salt (RFC 8291 appendix A). */
  asPrivate?: Buffer;
  salt?: Buffer;
}

/** RFC 8291 aes128gcm encryption of one message into a single record. Returns the HTTP request body. */
export function encryptPayload(plaintext: Buffer, uaPublic: Buffer, authSecret: Buffer, opts: EncryptOptions = {}): Buffer {
  if (plaintext.length > MAX_PLAINTEXT) throw new Error('push payload too large');
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('invalid subscription public key');
  if (authSecret.length !== 16) throw new Error('invalid subscription auth secret');
  const ecdh = createECDH('prime256v1');
  if (opts.asPrivate) ecdh.setPrivateKey(opts.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = opts.salt ?? randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdf(authSecret, shared, keyInfo, 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);
  return Buffer.concat([header, body]);
}
