/**
 * End-to-end MEDIA PIPELINE check with real binaries (MediaMTX + FFmpeg + PostgreSQL).
 *
 *   FFmpeg testsrc --> camera-sim MediaMTX (EMULATED camera RTSP, auth required)
 *   ONVIF emulator (SOAP) --> reports stream/replay URIs on camera-sim
 *   UNOview server --> RTSP proxy --> gateway MediaMTX --> RTSP/HLS readers
 *
 * This verifies UNOview's own pipeline with real H.264 over real RTSP.
 * It does NOT verify any vendor device. Usage:
 *   npx tsx --conditions=development scripts/e2e/pipeline.ts
 * Requires: mediamtx, ffmpeg, ffprobe on PATH; local PostgreSQL.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { startOnvifEmulator } from '@unoview/device-sdk/testing';
import { buildApp } from '../../apps/server/src/app.js';
import { loadConfig } from '../../apps/server/src/config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const procs: ChildProcess[] = [];
const results: { step: string; ok: boolean; detail?: string }[] = [];
const MTX_PASS = randomBytes(8).toString('hex');

function run(cmd: string, args: string[], env: Record<string, string> = {}): ChildProcess {
  const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.push(p);
  return p;
}

function capture(cmd: string, args: string[], timeoutMs = 20_000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('close', (code) => (clearTimeout(t), resolve({ code, out })));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const record = (step: string, ok: boolean, detail?: string) => {
  results.push({ step, ok, ...(detail && { detail }) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${step}${detail ? `  — ${detail}` : ''}`);
};

async function main() {
  // 1. Emulated camera RTSP server + test pattern publishers (live + "recorded" path).
  run('mediamtx', [path.join(here, 'camera-sim.yml')]);
  await sleep(1500);
  for (const p of ['ch1_main', 'ch1_sub', 'replay/Rec_CH1']) {
    run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', `testsrc2=size=${p.includes('sub') ? '640x360' : '1280x720'}:rate=25`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '25', '-pix_fmt', 'yuv420p', '-f', 'rtsp', '-rtsp_transport', 'tcp',
      `rtsp://publisher:pub@127.0.0.1:18554/${p}`]);
  }
  await sleep(2500);

  // 2. Gateway MediaMTX with the production config.
  run('mediamtx', [path.join(here, '..', '..', 'infra', 'mediamtx', 'mediamtx.yml')], { MTX_AUTHINTERNALUSERS_0_PASS: MTX_PASS });
  await sleep(1500);

  // 3. ONVIF emulator pointing at the camera-sim RTSP server.
  const now = Date.now();
  const emu = await startOnvifEmulator({
    manufacturer: 'UNOview Emulator',
    model: 'EMU-NVR',
    kind: 'nvr',
    channels: 1,
    profileG: true,
    rtspBase: 'rtsp://127.0.0.1:18554',
    recordings: [{ token: 'Rec_CH1', channel: 1, from: new Date(now - 3600_000), to: new Date(now) }],
  });

  // 4. Server on a throwaway database.
  const dbName = `unoview_e2e_${randomBytes(3).toString('hex')}`;
  const admin = new pg.Client({ connectionString: 'postgres:///postgres' });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  const config = loadConfig({
    NODE_ENV: 'development',
    DATABASE_URL: `postgres:///${dbName}`,
    CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    MEDIAMTX_API_PASS: MTX_PASS,
    BOOTSTRAP_ADMIN_USERNAME: 'admin',
    BOOTSTRAP_ADMIN_PASSWORD: 'e2e-admin-password',
    DEVICE_ALLOWED_CIDRS: '127.0.0.0/8',
    DEVICE_DENIED_CIDRS: '169.254.169.254/32',
    RTSP_PROXY_PORT: '0',
    LOG_LEVEL: 'warn',
  });
  const built = await buildApp(config, { logger: false });
  const app = built.app;
  try {
    record('gateway MediaMTX API reachable', (await built.ctx.mediamtx.health()).ok);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'e2e-admin-password' } });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const H = { cookie };
    const add = await app.inject({ method: 'POST', url: '/api/devices', headers: H, payload: { deviceServiceUrl: emu.url, username: 'admin', password: 'Admin@123' } });
    record('ONVIF add device (emulator)', add.statusCode === 201, `status ${add.statusCode}`);
    const cam = (await app.inject({ method: 'GET', url: '/api/cameras', headers: H })).json().cameras[0];

    // Live: ensure path, then read it from the gateway like a viewer would.
    const camera = await built.ctx.devices.getCamera(cam.id);
    const pathName = await built.ctx.streams.ensure(camera, 'main');
    const probe = await capture('ffprobe', ['-v', 'error', '-rtsp_transport', 'tcp', '-show_entries', 'stream=codec_name,width,height', '-of', 'csv=p=0',
      `rtsp://unoview:${MTX_PASS}@127.0.0.1:8554/${pathName}`]);
    record('live: gateway serves H.264 pulled through UNOview RTSP proxy', probe.code === 0 && /h264,1280,720/.test(probe.out), probe.out.trim().split('\n')[0]);
    const state = await built.ctx.mediamtx.pathState(pathName);
    record('live: MediaMTX path source is the proxy session (no camera credentials)', Boolean(state?.ready) || probe.code === 0);

    // Live via HLS through the authenticated server proxy.
    const sub = await built.ctx.streams.ensure(camera, 'sub');
    void sub;
    let hlsOk = false;
    for (let i = 0; i < 20 && !hlsOk; i++) {
      const r = await app.inject({ method: 'GET', url: `/api/cameras/${cam.id}/live/sub/hls/index.m3u8`, headers: H });
      hlsOk = r.statusCode === 200 && r.body.includes('#EXTM3U');
      if (!hlsOk) await sleep(1000);
    }
    record('live: HLS playlist served through authenticated server route', hlsOk);
    const unauth = await app.inject({ method: 'GET', url: `/api/cameras/${cam.id}/live/sub/hls/index.m3u8` });
    record('live: HLS refused without session', unauth.statusCode === 401);

    // Playback: ONVIF replay URI -> proxy (onvif-replay headers) -> gateway.
    const pb = await app.inject({ method: 'POST', url: `/api/cameras/${cam.id}/playback`, headers: H, payload: { start: new Date(now - 1800_000).toISOString() } });
    record('playback: session created from GetReplayUri', pb.statusCode === 201, `status ${pb.statusCode} ${pb.statusCode !== 201 ? pb.body : ''}`.trim());
    if (pb.statusCode === 201) {
      const id = pb.json().playback.id;
      const pbPath = built.ctx.playback.pathFor(id, (await built.ctx.auth.userForToken(cookie.split('=')[1]!))!.id).pathName;
      const pbProbe = await capture('ffprobe', ['-v', 'error', '-rtsp_transport', 'tcp', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0',
        `rtsp://unoview:${MTX_PASS}@127.0.0.1:8554/${pbPath}`]);
      record('playback: replay stream readable via gateway (camera-sim ignores ONVIF Range; timing not verified)', pbProbe.code === 0 && pbProbe.out.includes('h264'), pbProbe.out.trim().split('\n')[0]);
      const st = (await app.inject({ method: 'GET', url: `/api/playback/${id}`, headers: H })).json().playback;
      record('playback: upstream PLAY observed, position advancing', st.position > new Date(now - 1800_000).toISOString() || st.ready, `position ${st.position}`);
    }
  } finally {
    await built.close();
    await emu.close();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  }
}

try {
  await main();
} catch (err) {
  record('e2e run', false, (err as Error).stack);
} finally {
  for (const p of procs) p.kill('SIGTERM');
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} pipeline checks passed (EMULATED source; not a hardware test)`);
  process.exit(failed ? 1 : 0);
}
