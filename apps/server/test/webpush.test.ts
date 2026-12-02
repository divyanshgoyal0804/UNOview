import { createDecipheriv, createECDH, hkdfSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encryptPayload, fromB64u, generateVapidKeys, publicKeyOf, vapidAuthorization, verifyVapidJwt } from '../src/modules/push/webpush.js';

// RFC 8291 appendix A.
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

describe('RFC 8291 payload encryption', () => {
  it('reproduces the RFC test vector byte for byte', () => {
    const out = encryptPayload(Buffer.from(RFC.plaintext), fromB64u(RFC.uaPublic), fromB64u(RFC.auth), { asPrivate: fromB64u(RFC.asPrivate), salt: fromB64u(RFC.salt) });
    expect(out.toString('base64url')).toBe(RFC.body);
  });

  it('round-trips for a user agent that decrypts per RFC 8291 section 3.4', () => {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const auth = Buffer.from('0123456789abcdef');
    const message = JSON.stringify({ title: 'Camera tampered', body: 'Gate camera', n: 'x'.repeat(2000) });
    const body = encryptPayload(Buffer.from(message), ua.getPublicKey(), auth);
    const salt = body.subarray(0, 16);
    expect(body.readUInt32BE(16)).toBe(4096);
    const keyLen = body[20]!;
    const asPublic = body.subarray(21, 21 + keyLen);
    const record = body.subarray(21 + keyLen);
    const shared = ua.computeSecret(asPublic);
    const ikm = Buffer.from(hkdfSync('sha256', shared, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]), 32));
    const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const d = createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(record.subarray(record.length - 16));
    const plain = Buffer.concat([d.update(record.subarray(0, record.length - 16)), d.final()]);
    expect(plain[plain.length - 1]).toBe(2);
    expect(plain.subarray(0, -1).toString()).toBe(message);
  });

  it('refuses oversize payloads and malformed subscription keys', () => {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    expect(() => encryptPayload(Buffer.alloc(4000), ua.getPublicKey(), Buffer.alloc(16))).toThrow(/too large/);
    expect(() => encryptPayload(Buffer.from('x'), Buffer.alloc(10), Buffer.alloc(16))).toThrow(/public key/);
    expect(() => encryptPayload(Buffer.from('x'), ua.getPublicKey(), Buffer.alloc(3))).toThrow(/auth/);
  });
});

describe('VAPID (RFC 8292)', () => {
  it('generates a P-256 key pair and derives the public key from the private scalar', () => {
    const k = generateVapidKeys();
    expect(fromB64u(k.publicKey)).toHaveLength(65);
    expect(fromB64u(k.privateKey)).toHaveLength(32);
    expect(publicKeyOf(k.privateKey)).toBe(k.publicKey);
  });

  it('signs a verifiable ES256 JWT bound to the push service origin', () => {
    const k = generateVapidKeys();
    const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', k, 'mailto:ops@example.com', 1_000_000);
    const m = /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]+)$/.exec(header);
    expect(m).not.toBeNull();
    expect(m![2]).toBe(k.publicKey);
    const claims = verifyVapidJwt(m![1]!, k.publicKey);
    expect(claims).toEqual({ aud: 'https://fcm.googleapis.com', exp: 1_000_000 + 12 * 3600, sub: 'mailto:ops@example.com' });
    expect(verifyVapidJwt(m![1]!, generateVapidKeys().publicKey)).toBeNull();
  });
});
