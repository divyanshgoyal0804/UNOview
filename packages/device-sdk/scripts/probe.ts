/**
 * Hardware interoperability probe. Run this against a REAL camera/NVR and attach
 * the JSON report to the hardware test checklist (docs/HARDWARE_TEST_CHECKLIST.md).
 *
 *   ONVIF_PASSWORD=... npm run probe -- --url http://192.168.1.108/onvif/device_service --user admin \
 *       [--rtsp] [--search-hours 24] [--out ./reports] [--allow-cidr 10.20.0.0/16]
 *
 * The password is read from ONVIF_PASSWORD (never argv). Credentials are not written to the report.
 * --rtsp runs ffprobe against each stream URI (requires ffprobe on PATH).
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  AdapterRegistry,
  DeviceError,
  NetworkPolicy,
  probeDevice,
  redactUrl,
  withRtspCredentials,
} from '../src/index.js';

const args = process.argv.slice(2);
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (n: string) => args.includes(`--${n}`);

const url = opt('url');
const user = opt('user') ?? 'admin';
const password = process.env.ONVIF_PASSWORD;
if (!url || !password) {
  console.error('usage: ONVIF_PASSWORD=... npm run probe -- --url <device_service URL> [--user admin] [--rtsp] [--search-hours 24] [--out dir]');
  process.exit(2);
}

// --allow-cidr 127.0.0.0/8 lets the probe reach a local emulator; the default policy mirrors the server's.
const extra = opt('allow-cidr');
const policy = extra
  ? NetworkPolicy.default({ allowedCidrs: [...NetworkPolicy.default().config.allowedCidrs, extra], deniedCidrs: NetworkPolicy.default().config.deniedCidrs.filter((c) => c !== extra) })
  : NetworkPolicy.default();
const registry = new AdapterRegistry();
const ctx = { policy, log: (level: string, msg: string, data?: Record<string, unknown>) => console.error(`[${level}] ${msg}`, data ? JSON.stringify(data) : '') };
const target = { deviceServiceUrl: url, credentials: { username: user, password }, timeoutMs: 10_000 };

function ffprobe(uri: string): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const p = spawn('ffprobe', ['-v', 'error', '-rtsp_transport', 'tcp', '-show_entries', 'stream=codec_type,codec_name,width,height,avg_frame_rate', '-of', 'json', '-timeout', '10000000', uri]);
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', (e) => resolve({ ok: false, output: e.message }));
    p.on('close', (code) => resolve({ ok: code === 0, output: out.replaceAll(password!, '***') }));
  });
}

const report: Record<string, unknown> = { tool: 'unoview-probe', at: new Date().toISOString(), deviceServiceUrl: url, username: user, steps: [] as unknown[] };
const steps = report.steps as { step: string; ok: boolean; detail?: unknown }[];
const step = (name: string, ok: boolean, detail?: unknown) => {
  steps.push({ step: name, ok, ...(detail !== undefined && { detail }) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
};

try {
  const r = await probeDevice(registry, target, ctx);
  step('authenticate + GetDeviceInformation', true, r.information);
  step('capabilities', true, r.capabilities);
  step(`media profiles (${r.profiles.length})`, r.profiles.length > 0, r.profiles);
  step(`stream URIs (${r.streams.length}/${r.profiles.length})`, r.streams.length > 0, r.streams);
  report.adapterId = r.adapterId;
  report.kind = r.kind;
  report.warnings = r.warnings;
  if (r.recordingSummary) step('recording summary', true, r.recordingSummary);

  if (flag('rtsp')) {
    for (const s of r.streams) {
      const res = await ffprobe(withRtspCredentials(s.uri, user, password));
      step(`RTSP ${s.profileToken} ${redactUrl(s.uri)}`, res.ok, res.output.trim().slice(0, 2000));
    }
  }

  if (r.capabilities.recordingSearch) {
    const hours = Number(opt('search-hours') ?? 24);
    const adapter = registry.create(r.adapterId, target, ctx);
    try {
      const to = new Date();
      const from = new Date(to.getTime() - hours * 3600_000);
      const res = await adapter.searchRecordings({ from, to });
      step(`recording search (last ${hours} h): ${res.recordings.length} recordings, ${res.segments.length} segments`, true, res);
      const first = res.segments[0];
      if (first) {
        const src = await adapter.getPlaybackSource({ recordingToken: first.recordingToken, start: new Date(first.start), channel: 1 });
        step('GetReplayUri / playback source', true, { ...src, uri: redactUrl(src.uri) });
        if (flag('rtsp')) {
          // Plain ffprobe ignores ONVIF replay headers; this only checks the URI answers DESCRIBE.
          const res2 = await ffprobe(withRtspCredentials(src.uri, user, password));
          step('replay URI answers RTSP DESCRIBE (no onvif-replay headers)', res2.ok, res2.output.trim().slice(0, 2000));
        }
      }
    } catch (err) {
      step('recording search / replay', false, { code: (err as DeviceError).code, message: (err as Error).message });
    } finally {
      await adapter.close();
    }
  } else {
    step('recording search', false, 'device does not advertise the ONVIF Search service');
  }
} catch (err) {
  step('probe', false, { code: (err as DeviceError).code, message: (err as Error).message });
}

const outDir = opt('out');
if (outDir) {
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `probe-${new URL(url).hostname}-${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(`report written to ${file}`);
} else {
  console.log(JSON.stringify(report, null, 2));
}
