import { createHash } from 'node:crypto';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatClock,
  getHeader,
  NetworkPolicy,
  parseChallenges,
  RtspAuthenticator,
  RtspReplayProxy,
  RtspStreamParser,
  serialize,
  type RtspMessage,
} from '../src/index.js';

// MOCKED-PROTOCOL TESTS: fake RTSP server modelled on ONVIF Streaming Spec replay behaviour.

const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const policy = NetworkPolicy.default({ allowedCidrs: ['127.0.0.0/8'], deniedCidrs: [] });

interface FakeNvr {
  port: number;
  requests: RtspMessage[];
  close(): Promise<void>;
}

/** Fake NVR replay server: Digest auth, requires onvif-replay, absolute SDP control URLs. */
async function startFakeNvr(opts: { requireReplay: boolean } = { requireReplay: true }): Promise<FakeNvr> {
  const requests: RtspMessage[] = [];
  const realm = 'NVR';
  const nonce = 'abc123nonce';
  let port = 0;
  const server = net.createServer((sock) => {
    const parser = new RtspStreamParser();
    sock.on('error', () => undefined);
    sock.on('data', (chunk) => {
      for (const item of parser.feed(chunk)) {
        if (item.type !== 'message') continue;
        requests.push(item);
        const [method, uri] = item.startLine.split(' ') as [string, string];
        const cseq = getHeader(item, 'CSeq') ?? '0';
        const reply = (status: string, headers: [string, string][] = [], body = '') =>
          sock.write(serialize({ type: 'message', startLine: `RTSP/1.0 ${status}`, headers: [['CSeq', cseq], ...headers], body: Buffer.from(body) }));
        if (method !== 'OPTIONS') {
          const auth = getHeader(item, 'Authorization');
          const expected = md5(`${md5(`admin:${realm}:s3cret`)}:${nonce}:${md5(`${method}:${uri}`)}`);
          if (!auth || !auth.includes(`response="${expected}"`)) {
            reply('401 Unauthorized', [['WWW-Authenticate', `Digest realm="${realm}", nonce="${nonce}"`]]);
            continue;
          }
          if (opts.requireReplay && ['DESCRIBE', 'SETUP', 'PLAY'].includes(method) && getHeader(item, 'Require') !== 'onvif-replay') {
            reply('551 Option not supported');
            continue;
          }
        }
        const base = `rtsp://127.0.0.1:${port}/onvif/replay/Rec_CH1`;
        switch (method) {
          case 'OPTIONS':
            reply('200 OK', [['Public', 'OPTIONS, DESCRIBE, SETUP, PLAY, PAUSE, TEARDOWN']]);
            break;
          case 'DESCRIBE': {
            const sdp = `v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=Replay\r\nt=0 0\r\na=control:${base}\r\nm=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\na=control:${base}/track1\r\n`;
            reply('200 OK', [['Content-Type', 'application/sdp'], ['Content-Base', `${base}/`], ['Server', 'SecretFirmware 1.0']], sdp);
            break;
          }
          case 'SETUP':
            reply('200 OK', [['Session', '12345678;timeout=60'], ['Transport', 'RTP/AVP/TCP;unicast;interleaved=0-1']]);
            break;
          case 'PLAY':
            reply('200 OK', [['Session', '12345678'], ['RTP-Info', `url=${base}/track1;seq=1;rtptime=0`]]);
            for (let i = 0; i < 3; i++) {
              const payload = Buffer.alloc(12 + 4, i);
              const frame = Buffer.concat([Buffer.from([0x24, 0, 0, payload.length]), payload]);
              sock.write(frame);
            }
            break;
          case 'TEARDOWN':
            reply('200 OK');
            sock.end();
            break;
          default:
            reply('405 Method Not Allowed');
        }
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as net.AddressInfo).port;
  return { port, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Minimal RTSP client like MediaMTX would act. */
function rtspClient(url: string) {
  const u = new URL(url);
  const sock = net.connect(Number(u.port), u.hostname);
  const parser = new RtspStreamParser();
  const messages: RtspMessage[] = [];
  const frames: Buffer[] = [];
  const waiters: (() => void)[] = [];
  let cseq = 0;
  sock.on('data', (c) => {
    for (const item of parser.feed(c)) {
      if (item.type === 'message') messages.push(item);
      else frames.push(item.raw);
    }
    waiters.splice(0).forEach((w) => w());
  });
  const until = async (pred: () => boolean, ms = 2000) => {
    const deadline = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error('timeout waiting for RTSP response');
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 50);
      });
    }
  };
  return {
    messages,
    frames,
    async request(method: string, uri: string, headers: [string, string][] = []): Promise<RtspMessage> {
      cseq += 1;
      const mine = String(cseq);
      sock.write(serialize({ type: 'message', startLine: `${method} ${uri} RTSP/1.0`, headers: [['CSeq', mine], ...headers], body: Buffer.alloc(0) }));
      await until(() => messages.some((m) => getHeader(m, 'CSeq') === mine));
      return messages.find((m) => getHeader(m, 'CSeq') === mine)!;
    },
    until,
    close: () => void sock.destroy(),
  };
}

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

async function setup(mode: 'onvif-replay' | 'passthrough' = 'onvif-replay', extra: { scale?: number } = {}) {
  const nvr = await startFakeNvr({ requireReplay: mode === 'onvif-replay' });
  const proxy = new RtspReplayProxy({ listenHost: '127.0.0.1', listenPort: 0, advertiseHost: '127.0.0.1', policy });
  await proxy.start();
  cleanup.push(() => nvr.close(), () => proxy.stop());
  const start = new Date(Date.UTC(2026, 10, 26, 10, 0, 0));
  const end = new Date(Date.UTC(2026, 10, 26, 11, 0, 0));
  const session = proxy.createSession({
    upstreamUri: `rtsp://127.0.0.1:${nvr.port}/onvif/replay/Rec_CH1`,
    credentials: { username: 'admin', password: 's3cret' },
    mode,
    start,
    end,
    ...extra,
  });
  return { nvr, proxy, session, start, end };
}

describe('RTSP replay proxy', () => {
  it('performs the full replay handshake with digest auth and ONVIF header injection', async () => {
    const { nvr, proxy, session } = await setup('onvif-replay', { scale: 2 });
    const plays: string[] = [];
    proxy.on('play', (info) => plays.push(info.id));
    const client = rtspClient(session.url);
    cleanup.push(() => client.close());

    expect(session.url).toMatch(/^rtsp:\/\/127\.0\.0\.1:\d+\/replay\/[0-9a-f]{32}\/o0\/onvif\/replay\/Rec_CH1$/);
    const desc = await client.request('DESCRIBE', session.url, [['Accept', 'application/sdp']]);
    expect(desc.startLine).toBe('RTSP/1.0 200 OK'); // 401 handled inside the proxy
    const sdp = desc.body.toString();
    // No device address, port or firmware banner may leak to the client.
    expect(sdp).not.toContain(`:${nvr.port}`);
    expect(getHeader(desc, 'Content-Base')).toBe(`${session.url}/`);
    expect(getHeader(desc, 'Server')).toBeUndefined();
    expect(sdp).toContain(`a=control:${session.url}/track1`);

    const setupRes = await client.request('SETUP', `${session.url}/track1`, [['Transport', 'RTP/AVP/TCP;unicast;interleaved=0-1']]);
    expect(setupRes.startLine).toBe('RTSP/1.0 200 OK');
    const play = await client.request('PLAY', session.url, [['Session', '12345678'], ['Range', 'npt=0-']]);
    expect(play.startLine).toBe('RTSP/1.0 200 OK');
    expect(getHeader(play, 'RTP-Info')).toBe(`url=${session.url}/track1;seq=1;rtptime=0`);
    await client.until(() => client.frames.length === 3);
    expect(client.frames[2]!.subarray(4).every((b) => b === 2)).toBe(true);
    expect(plays).toEqual([session.id]);

    // What the NVR saw:
    const upstreamPlay = nvr.requests.filter((r) => r.startLine.startsWith('PLAY')).at(-1)!;
    expect(upstreamPlay.startLine).toBe(`PLAY rtsp://127.0.0.1:${nvr.port}/onvif/replay/Rec_CH1 RTSP/1.0`);
    expect(getHeader(upstreamPlay, 'Require')).toBe('onvif-replay');
    expect(getHeader(upstreamPlay, 'Range')).toBe('clock=20261126T100000Z-20261126T110000Z');
    expect(getHeader(upstreamPlay, 'Scale')).toBe('2');
    expect(getHeader(upstreamPlay, 'Authorization')).toMatch(/^Digest /);
    const upstreamSetup = nvr.requests.filter((r) => r.startLine.startsWith('SETUP')).at(-1)!;
    expect(upstreamSetup.startLine).toBe(`SETUP rtsp://127.0.0.1:${nvr.port}/onvif/replay/Rec_CH1/track1 RTSP/1.0`);
    expect(proxy.getSession(session.id)?.playStartedAt).toBeInstanceOf(Date);
  });

  it('refuses UDP transport (device would stream to the proxy host)', async () => {
    const { session } = await setup();
    const client = rtspClient(session.url);
    cleanup.push(() => client.close());
    await client.request('DESCRIBE', session.url);
    const res = await client.request('SETUP', `${session.url}/track1`, [['Transport', 'RTP/AVP;unicast;client_port=5000-5001']]);
    expect(res.startLine).toBe('RTSP/1.0 461 Unsupported Transport');
  });

  it('passthrough mode proxies vendor URLs without ONVIF headers', async () => {
    const { nvr, session } = await setup('passthrough');
    const client = rtspClient(session.url);
    cleanup.push(() => client.close());
    await client.request('DESCRIBE', session.url);
    await client.request('SETUP', `${session.url}/track1`, [['Transport', 'RTP/AVP/TCP;unicast;interleaved=0-1']]);
    await client.request('PLAY', session.url, [['Range', 'npt=0-']]);
    const up = nvr.requests.filter((r) => r.startLine.startsWith('PLAY')).at(-1)!;
    expect(getHeader(up, 'Require')).toBeUndefined();
    expect(getHeader(up, 'Range')).toBe('npt=0-');
  });

  it('rejects unknown session ids and closes the connection', async () => {
    const { session } = await setup();
    const forged = session.url.replace(/[0-9a-f]{32}/, 'f'.repeat(32));
    const client = rtspClient(forged);
    cleanup.push(() => client.close());
    const res = await client.request('DESCRIBE', forged);
    expect(res.startLine).toBe('RTSP/1.0 404 Not Found');
  });

  it('validates upstream URIs against network policy and refuses embedded credentials', async () => {
    const proxy = new RtspReplayProxy({ listenHost: '127.0.0.1', listenPort: 0, advertiseHost: '127.0.0.1', policy: NetworkPolicy.default() });
    await proxy.start();
    cleanup.push(() => proxy.stop());
    const credentials = { username: 'a', password: 'b' };
    expect(() => proxy.createSession({ upstreamUri: 'rtsp://169.254.169.254/x', credentials, mode: 'passthrough' })).toThrow(/policy/);
    expect(() => proxy.createSession({ upstreamUri: 'rtsp://u:p@192.168.1.5/x', credentials, mode: 'passthrough' })).toThrow(/credentials/);
    expect(() => proxy.createSession({ upstreamUri: 'rtsp://192.168.1.5/x', credentials, mode: 'passthrough', scale: 0 })).toThrow(/scale/);
  });

  it('closeSession() tears down active connections', async () => {
    const { proxy, session } = await setup();
    const client = rtspClient(session.url);
    cleanup.push(() => client.close());
    await client.request('DESCRIBE', session.url);
    expect(proxy.getSession(session.id)?.activeConnections).toBe(1);
    proxy.closeSession(session.id);
    expect(proxy.getSession(session.id)).toBeUndefined();
  });
});

describe('RTSP helpers', () => {
  it('parses messages split across chunks and interleaved frames', () => {
    const p = new RtspStreamParser();
    const msg = Buffer.from('RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: 4\r\n\r\nabcd');
    const frame = Buffer.from([0x24, 1, 0, 2, 9, 9]);
    const all = Buffer.concat([msg, frame]);
    expect(p.feed(all.subarray(0, 10))).toEqual([]);
    const items = p.feed(all.subarray(10));
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ type: 'message', startLine: 'RTSP/1.0 200 OK' });
    expect(items[1]).toMatchObject({ type: 'interleaved', channel: 1 });
  });

  it('rejects garbage', () => {
    expect(() => new RtspStreamParser().feed(Buffer.from('HELLO WORLD\r\n\r\n'))).toThrow();
  });

  it('formats ONVIF clock ranges', () => {
    expect(formatClock(new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 678)))).toBe('20260102T030405Z');
  });

  it('computes RFC 2617 digest with qop=auth and prefers Digest over Basic', () => {
    const a = new RtspAuthenticator('admin', 'pw');
    expect(a.accept(['Basic realm="x"', 'Digest realm="r", nonce="n", qop="auth"'])).toBe(true);
    const h = a.header('DESCRIBE', 'rtsp://h/x')!;
    expect(h).toMatch(/^Digest username="admin", realm="r", nonce="n", uri="rtsp:\/\/h\/x", qop=auth, nc=00000001, cnonce="[0-9a-f]+", response="[0-9a-f]{32}"$/);
    expect(parseChallenges(['Digest realm="a\\"b", nonce=xyz'])[0]!.params).toEqual({ realm: 'a"b', nonce: 'xyz' });
  });
});
