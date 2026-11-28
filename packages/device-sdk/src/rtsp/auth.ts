import { createHash, randomBytes } from 'node:crypto';

export interface AuthChallenge {
  scheme: 'Digest' | 'Basic';
  params: Record<string, string>;
}

/** Parse every challenge from WWW-Authenticate header values. */
export function parseChallenges(values: string[]): AuthChallenge[] {
  const out: AuthChallenge[] = [];
  for (const value of values) {
    const m = /^\s*(Digest|Basic)\s*(.*)$/i.exec(value);
    if (!m) continue;
    const scheme = m[1]!.toLowerCase() === 'digest' ? 'Digest' : 'Basic';
    const params: Record<string, string> = {};
    const re = /(\w+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g;
    let p: RegExpExecArray | null;
    while ((p = re.exec(m[2] ?? ''))) params[p[1]!.toLowerCase()] = (p[2] ?? p[3] ?? '').replace(/\\(.)/g, '$1');
    out.push({ scheme, params });
  }
  return out;
}

const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Stateful credential helper for one upstream RTSP connection. */
export class RtspAuthenticator {
  private challenge: AuthChallenge | null = null;
  private nc = 0;

  constructor(
    private readonly username: string,
    private readonly password: string,
  ) {}

  get hasChallenge(): boolean {
    return this.challenge !== null;
  }

  /** Accept a 401's challenges. Prefers Digest (SHA-256 > MD5) over Basic. Returns false if unusable. */
  accept(values: string[]): boolean {
    const challenges = parseChallenges(values);
    const digest =
      challenges.find((c) => c.scheme === 'Digest' && /sha-256/i.test(c.params['algorithm'] ?? '')) ??
      challenges.find((c) => c.scheme === 'Digest' && !/sess/i.test(c.params['algorithm'] ?? ''));
    const chosen = digest ?? challenges.find((c) => c.scheme === 'Basic') ?? null;
    if (!chosen) return false;
    this.challenge = chosen;
    this.nc = 0;
    return true;
  }

  header(method: string, uri: string): string | null {
    const c = this.challenge;
    if (!c) return null;
    if (c.scheme === 'Basic') {
      return `Basic ${Buffer.from(`${this.username}:${this.password}`).toString('base64')}`;
    }
    const realm = c.params['realm'] ?? '';
    const nonce = c.params['nonce'] ?? '';
    const algorithm = c.params['algorithm'];
    const hash = algorithm && /sha-256/i.test(algorithm) ? sha256 : md5;
    const ha1 = hash(`${this.username}:${realm}:${this.password}`);
    const ha2 = hash(`${method}:${uri}`);
    const qop = (c.params['qop'] ?? '')
      .split(',')
      .map((s) => s.trim())
      .includes('auth')
      ? 'auth'
      : null;
    const parts = [`username="${this.username}"`, `realm="${realm}"`, `nonce="${nonce}"`, `uri="${uri}"`];
    let response: string;
    if (qop) {
      this.nc += 1;
      const nc = this.nc.toString(16).padStart(8, '0');
      const cnonce = randomBytes(8).toString('hex');
      response = hash(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`);
      parts.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
    } else {
      response = hash(`${ha1}:${nonce}:${ha2}`);
    }
    parts.push(`response="${response}"`);
    if (algorithm) parts.push(`algorithm=${algorithm}`);
    if (c.params['opaque']) parts.push(`opaque="${c.params['opaque']}"`);
    return `Digest ${parts.join(', ')}`;
  }
}
