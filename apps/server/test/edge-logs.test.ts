import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeMessage, EDGE_PROTOCOL_VERSION } from '@unoview/device-sdk';
import WebSocket from 'ws';
import { ADMIN, login, startTestServer, type TestServer } from './helpers.js';
import { waitFor } from './workforce-helpers.js';

let s: TestServer;
let cookie: string;
let siteId: string;
let ws: WebSocket;
let base: string;

const send = (lines: unknown[]) => ws.send(encodeMessage({ type: 'log', lines } as never));
const get = async (url: string, c = cookie) => s.built.app.inject({ method: 'GET', url, headers: { cookie: c } });

beforeAll(async () => {
  s = await startTestServer();
  await s.built.app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(s.built.app.server.address() as { port: number }).port}`;
  cookie = await login(s, ADMIN.username, ADMIN.password);
  siteId = (await s.built.app.inject({ method: 'POST', url: '/api/sites', headers: { cookie }, payload: { name: 'Remote', mode: 'edge' } })).json().site.id;
  const token = (await s.built.app.inject({ method: 'POST', url: `/api/sites/${siteId}/edge-agent`, headers: { cookie }, payload: {} })).json().token;
  ws = new WebSocket(base.replace('http', 'ws') + '/api/edge/connect', { headers: { Authorization: `Bearer ${token}` } });
  await new Promise<void>((r, j) => (ws.once('open', () => r()), ws.once('error', j)));
  ws.send(encodeMessage({ type: 'hello', protocol: EDGE_PROTOCOL_VERSION, agentVersion: 't', hostname: 'box', mediaHost: '127.0.0.1' }));
  await waitFor(() => s.built.ctx.edge.isOnline(siteId));
});
afterAll(async () => {
  ws.close();
  await s.close();
});

describe('edge log shipping', () => {
  it('stores lines from the agent and lists them oldest-to-newest', async () => {
    send([
      { t: new Date().toISOString(), level: 'info', source: 'agent', msg: 'connected to central' },
      { t: new Date().toISOString(), level: 'error', source: 'journal:mediamtx', msg: 'ERR [path live_1] RTP packets are too big' },
    ]);
    await waitFor(async () => ((await get(`/api/sites/${siteId}/logs`)).json().lines as unknown[]).length === 2);
    const r = (await get(`/api/sites/${siteId}/logs`)).json();
    expect(r.lines.map((l: { msg: string }) => l.msg)).toEqual(['connected to central', 'ERR [path live_1] RTP packets are too big']);
    expect(r.sources).toEqual(['agent', 'journal:mediamtx']);
    expect(r.online).toBe(true);
  });

  it('filters by level, source and text; pages backwards', async () => {
    send(Array.from({ length: 5 }, (_, i) => ({ t: new Date().toISOString(), level: 'warn', source: 'agent', msg: `warn number ${i}` })));
    await waitFor(async () => ((await get(`/api/sites/${siteId}/logs?limit=100`)).json().lines as unknown[]).length === 7);
    const errors = (await get(`/api/sites/${siteId}/logs?level=error`)).json().lines;
    expect(errors).toHaveLength(1);
    expect((await get(`/api/sites/${siteId}/logs?source=journal:mediamtx`)).json().lines).toHaveLength(1);
    expect((await get(`/api/sites/${siteId}/logs?q=NUMBER%203`)).json().lines).toHaveLength(1);
    expect((await get(`/api/sites/${siteId}/logs?q=%25`)).json().lines).toHaveLength(0); // LIKE wildcards are literal
    const page1 = (await get(`/api/sites/${siteId}/logs?limit=3`)).json().lines;
    expect(page1).toHaveLength(3);
    const page2 = (await get(`/api/sites/${siteId}/logs?limit=3&before=${page1[0].id}`)).json().lines;
    expect(page2.at(-1).id).toBeLessThan(page1[0].id);
  });

  it('sanitises bad input instead of failing', async () => {
    send([{ level: 'nonsense', source: '../../etc', msg: 'odd' }, { msg: '' }, 'junk', null, { t: '1999-01-01', msg: 'old clock' }]);
    await waitFor(async () => ((await get(`/api/sites/${siteId}/logs?q=odd`)).json().lines as unknown[]).length === 1);
    const odd = (await get(`/api/sites/${siteId}/logs?q=odd`)).json().lines[0];
    expect(odd.level).toBe('info');
    expect(odd.source).toBe('agent');
    const old = (await get(`/api/sites/${siteId}/logs?q=old%20clock`)).json().lines[0];
    expect(new Date(old.t).getFullYear()).toBeGreaterThan(2000);
  });

  it('is admin only', async () => {
    await s.built.app.inject({ method: 'POST', url: '/api/users', headers: { cookie }, payload: { username: 'oper', password: 'operator-password-1', role: 'operator' } });
    const oper = await login(s, 'oper', 'operator-password-1');
    expect((await get(`/api/sites/${siteId}/logs`, oper)).statusCode).toBe(403);
    expect((await get(`/api/sites/${siteId}/logs/stream`, oper)).statusCode).toBe(403);
    expect((await s.built.app.inject({ method: 'GET', url: `/api/sites/${siteId}/logs` })).statusCode).toBe(401);
  });

  it('streams new lines live, replaying what the page missed', async () => {
    const before = (await get(`/api/sites/${siteId}/logs?limit=1`)).json().lines[0].id as number;
    send([{ t: new Date().toISOString(), level: 'info', source: 'agent', msg: 'missed while loading' }]);
    await waitFor(async () => ((await get(`/api/sites/${siteId}/logs?after=${before}`)).json().lines as unknown[]).length === 1);

    const res = await fetch(`${base}/api/sites/${siteId}/logs/stream?after=${before}&level=info`, { headers: { cookie } });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    let text = '';
    const read = async (needle: string) => {
      const end = Date.now() + 5000;
      while (!text.includes(needle)) {
        if (Date.now() > end) throw new Error(`stream never showed "${needle}": ${text}`);
        const { value } = await reader.read();
        text += new TextDecoder().decode(value);
      }
    };
    await read('missed while loading');
    send([
      { t: new Date().toISOString(), level: 'debug', source: 'agent', msg: 'hidden by the level filter' },
      { t: new Date().toISOString(), level: 'warn', source: 'agent', msg: 'live line' },
    ]);
    await read('live line');
    expect(text).not.toContain('hidden by the level filter');
    expect(text.match(/live line/g)).toHaveLength(1);
    await reader.cancel();
  });

  it('prunes by age', async () => {
    await s.built.ctx.db.query("UPDATE edge_logs SET ts = now() - interval '5 days' WHERE message = 'connected to central'");
    expect(await s.built.ctx.edgeLogs.prune(72)).toBe(1);
  });

  it('protects the database from a flood', async () => {
    const before = ((await get(`/api/sites/${siteId}/logs?limit=1000`)).json().lines as unknown[]).length;
    for (let i = 0; i < 5; i++) send(Array.from({ length: 400 }, (_, j) => ({ t: new Date().toISOString(), level: 'info', source: 'agent', msg: `flood ${i}-${j}` })));
    await new Promise((r) => setTimeout(r, 800));
    const stored = (await s.built.ctx.db.query("SELECT count(*)::int AS n FROM edge_logs WHERE message LIKE 'flood %'")).rows[0].n as number;
    expect(stored).toBeLessThan(1000);
    expect(stored).toBeGreaterThan(0);
    expect(before).toBeGreaterThan(0);
  });
});
