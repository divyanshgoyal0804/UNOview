import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeMessage, encodeMessage, expandCidr } from '@unoview/device-sdk';
import { loadConfig } from '../src/config.js';
import { CredentialCipher, hashPassword, verifyPassword } from '../src/lib/crypto.js';

const key = () => randomBytes(32).toString('base64');

describe('credential encryption', () => {
  it('round-trips with AES-256-GCM, random IV per value', () => {
    const c = new CredentialCipher(key());
    const a = c.encrypt('p@ss');
    const b = c.encrypt('p@ss');
    expect(a).not.toBe(b);
    expect(a).not.toContain('p@ss');
    expect(c.decrypt(a)).toBe('p@ss');
  });

  it('detects tampering', () => {
    const c = new CredentialCipher(key());
    const parts = c.encrypt('secret').split('.');
    parts[4] = Buffer.from('xxxxxx').toString('base64url');
    expect(() => c.decrypt(parts.join('.'))).toThrow();
  });

  it('supports key rotation (decrypt with previous key, re-encrypt with new)', () => {
    const oldKey = key();
    const old = new CredentialCipher(oldKey);
    const env = old.encrypt('legacy');
    const rotated = new CredentialCipher(key(), oldKey);
    expect(rotated.decrypt(env)).toBe('legacy');
    expect(rotated.needsRotation(env)).toBe(true);
    expect(rotated.needsRotation(rotated.encrypt('x'))).toBe(false);
    expect(() => new CredentialCipher(key()).decrypt(env)).toThrow(/unknown key/);
  });

  it('rejects keys that are not 32 bytes', () => {
    expect(() => new CredentialCipher(Buffer.alloc(16).toString('base64'))).toThrow(/32 bytes/);
  });
});

describe('password hashing', () => {
  it('verifies correct passwords only', async () => {
    const h = await hashPassword('correct horse battery');
    expect(h).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
    expect(await verifyPassword('x', 'garbage')).toBe(false);
  });
});

describe('configuration guards', () => {
  const base = { DATABASE_URL: 'postgres:///x', CREDENTIAL_ENCRYPTION_KEY: key(), MEDIAMTX_API_PASS: 'x' };
  it('refuses unauthenticated discovery and insecure cookies in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', COOKIE_SECURE: 'true', DISCOVERY_DEV_UNAUTHENTICATED: 'true' })).toThrow(/DISCOVERY/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/COOKIE_SECURE/);
    expect(loadConfig({ ...base, NODE_ENV: 'production', COOKIE_SECURE: 'true' }).NODE_ENV).toBe('production');
  });
  it('reports missing required settings', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });
});

describe('edge protocol codec', () => {
  it('round-trips dates inside RPC params', () => {
    const from = new Date('2026-11-26T10:00:00.000Z');
    const msg = decodeMessage(encodeMessage({ type: 'req', id: '1', method: 'searchRecordings', params: [{ key: 'k' }, { from, to: from }] }));
    expect(msg.type).toBe('req');
    const p = (msg as unknown as { params: [unknown, { from: Date }] }).params[1];
    expect(p.from).toBeInstanceOf(Date);
    expect(p.from.toISOString()).toBe(from.toISOString());
  });
  it('rejects non-messages', () => {
    expect(() => decodeMessage('[]')).toThrow();
    expect(() => decodeMessage('not json')).toThrow();
  });
});

describe('subnet sweep expansion', () => {
  it('expands /24 to 254 hosts and refuses large ranges', () => {
    const hosts = expandCidr('192.168.1.0/24');
    expect(hosts).toHaveLength(254);
    expect(hosts[0]).toBe('192.168.1.1');
    expect(hosts.at(-1)).toBe('192.168.1.254');
    expect(expandCidr('10.0.0.5/32')).toEqual(['10.0.0.5']);
    expect(() => expandCidr('10.0.0.0/8')).toThrow(/prefix/);
    expect(() => expandCidr('nope')).toThrow();
  });
});
