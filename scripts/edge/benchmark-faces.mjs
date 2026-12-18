// From a built checkout, with synthetic pixels only. No camera access, image files or exported vectors.
import { loadFaceEngine, isEmbeddingModel } from '../../apps/edge-agent/dist/workforce/models.js';
import { FACE_TEMPLATE_POINTS } from '../../apps/edge-agent/dist/workforce/face.js';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
const root = resolve(import.meta.dirname, '../..');
if (existsSync(resolve(root, '.env.edge'))) process.loadEnvFile(resolve(root, '.env.edge'));
const model = process.argv[2] ?? 'auraface-v1';
if (!isEmbeddingModel(model) || /^(false|off|0|no)$/i.test(process.env.WORKFORCE_FACE_RECOGNITION ?? '')) throw Error('Unknown model or local face processing disabled');
const threads = Number(process.env.WORKFORCE_FACE_THREADS ?? 2);
if (!Number.isInteger(threads) || threads < 1 || threads > 4) throw Error('Choose 1 to 4 face threads');
const engine = await loadFaceEngine(resolve(root, process.env.WORKFORCE_FACE_MODEL_DIR || 'models'), threads);
const frame = { width: 160, height: 160, data: Uint8Array.from({ length: 160 * 160 * 3 }, (_, i) => (i * 13 + (i >> 8)) % 251), at: 0 };
const face = { box: { x1: 24, y1: 24, x2: 136, y2: 136 }, score: 1, landmarks: FACE_TEMPLATE_POINTS.map(([x,y]) => [x+24, y+24]) };
try {
  await engine.setModel(model);
  for (let i = 0; i < 5; i++) await engine.embed(frame, face);
  const times = [], cpu = process.cpuUsage(), start = performance.now();
  for (let i = 0; i < 50; i++) {
    const t = performance.now();
    const v = await engine.embed(frame, face);
    times.push(performance.now() - t);
    if (Math.abs(Math.hypot(...v) - 1) > 0.001) throw Error('Invalid output norm');
  }
  const elapsed = performance.now() - start, used = process.cpuUsage(cpu);
  times.sort((a,b) => a-b);
  console.log(JSON.stringify({ model, threads, samples: times.length, p50ms: times[24], p95ms: times[47],
    embeddingsPerSecond: times.length * 1000 / elapsed, cpuPercent: (used.user + used.system) / (10 * elapsed),
    rssMiB: process.memoryUsage().rss / 1048576 }));
} finally { await engine.close(); }
