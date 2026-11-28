/**
 * Local EMULATED device stack for development and demos (NOT hardware):
 *  - camera-sim MediaMTX on :18554 (RTSP, auth admin / Admin@123)
 *  - FFmpeg test patterns published as live and "recorded" streams
 *  - ONVIF emulated IP camera on http://127.0.0.1:18080/onvif/device_service
 *  - ONVIF emulated 4-channel NVR (Profile G) on http://127.0.0.1:18081/onvif/device_service
 *  - Emulated 8-channel CP Plus-style DVR WITHOUT ONVIF (Dahua HTTP API) on http://127.0.0.1:18082/
 *    (vendor live/playback URLs all map to one test pattern: MediaMTX ignores the query string)
 *
 * EMULATOR_HOST=0.0.0.0 makes the devices reachable from Docker containers (host.docker.internal).
 *
 * Usage: npm run dev:emulators     (requires mediamtx and ffmpeg on PATH)
 * Add devices in UNOview with username admin, password Admin@123.
 * The server must allow 127.0.0.0/8 (DEVICE_ALLOWED_CIDRS) to reach them.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startOnvifEmulator } from '@unoview/device-sdk/testing';

const here = path.dirname(fileURLToPath(import.meta.url));
const procs: ChildProcess[] = [];
const run = (cmd: string, args: string[]) => {
  const p = spawn(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'] });
  procs.push(p);
  return p;
};

run('mediamtx', [path.join(here, '..', 'e2e', 'camera-sim.yml')]);
await new Promise((r) => setTimeout(r, 1500));

const publish = (pathName: string, size: string, label: string) =>
  run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-re',
    '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=25`,
    '-vf', `drawtext=text='${label} %{localtime\\:%H\\\\\\:%M\\\\\\:%S}':x=24:y=24:fontsize=28:fontcolor=white:box=1:boxcolor=black@0.5`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-g', '25', '-pix_fmt', 'yuv420p',
    '-f', 'rtsp', '-rtsp_transport', 'tcp', `rtsp://publisher:pub@127.0.0.1:18554/${pathName}`,
  ]);

for (let ch = 1; ch <= 4; ch++) {
  publish(`ch${ch}_main`, '1280x720', `EMULATED CH${ch} MAIN`);
  publish(`ch${ch}_sub`, '640x360', `EMULATED CH${ch} SUB`);
}
for (let ch = 1; ch <= 4; ch++) publish(`replay/Rec_CH${ch}`, '1280x720', `EMULATED REPLAY CH${ch}`);
publish('cam/realmonitor', '1280x720', 'EMULATED DVR LIVE');
publish('cam/playback', '1280x720', 'EMULATED DVR PLAYBACK');

const host = process.env.EMULATOR_HOST ?? '127.0.0.1';
const now = Date.now();
const H = 3600_000;
const camera = await startOnvifEmulator(
  { manufacturer: 'UNOview Emulator', model: 'EMU-CAM-1', rtspBase: 'rtsp://127.0.0.1:18554', serialNumber: 'EMUCAM0001' },
  { host, port: 18080 },
);
const nvr = await startOnvifEmulator(
  {
    manufacturer: 'UNOview Emulator',
    model: 'EMU-NVR-4',
    kind: 'nvr',
    channels: 4,
    profileG: true,
    serialNumber: 'EMUNVR0001',
    rtspBase: 'rtsp://127.0.0.1:18554',
    recordings: [1, 2, 3, 4].map((ch) => ({
      token: `Rec_CH${ch}`,
      channel: ch,
      from: new Date(now - 20 * H),
      to: new Date(now + 24 * H),
      segments: [
        { start: new Date(now - 20 * H), end: new Date(now - 14 * H) },
        { start: new Date(now - 11 * H), end: new Date(now - 6 * H - ch * 600_000) },
        { start: new Date(now - 5 * H), end: new Date(now + 24 * H) },
      ],
    })),
  },
  { host, port: 18081 },
);
const dvr = await startOnvifEmulator(
  {
    onvif: false,
    vendorApi: 'dahua',
    manufacturer: 'CP PLUS',
    model: 'CP-UVR-0801E1-CS (EMULATED)',
    serialNumber: 'EMUDVR0001',
    channels: 8,
    tzOffsetMs: -new Date().getTimezoneOffset() * 60_000,
    recordings: Array.from({ length: 8 }, (_, i) => ({
      token: `dvr${i + 1}`,
      channel: i + 1,
      from: new Date(now - 20 * H),
      to: new Date(now + 24 * H),
      segments: [
        { start: new Date(now - 20 * H), end: new Date(now - 9 * H) },
        { start: new Date(now - 8 * H + i * 300_000), end: new Date(now + 24 * H) },
      ],
    })),
  },
  { host, port: 18082 },
);

console.log(`\nEMULATED devices ready (not hardware):
  camera: ${camera.url}
  NVR:    ${nvr.url}
  DVR (no ONVIF, CP Plus/Dahua API): ${dvr.url.replace('/onvif/device_service', '/')}
  credentials: admin / Admin@123\n`);

const stop = async () => {
  for (const p of procs) p.kill('SIGTERM');
  await camera.close();
  await nvr.close();
  await dvr.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
