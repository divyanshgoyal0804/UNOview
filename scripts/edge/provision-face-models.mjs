// Standalone, no npm install or credentials required. Run as the edge service user.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

const root = resolve(import.meta.dirname, '../..');
const envFile = resolve(root, '.env.edge');
const env = { ...(existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {}), ...process.env };
if (/^(0|false|off|no)$/i.test(env.WORKFORCE_FACE_RECOGNITION?.trim())) {
  console.log('Face processing disabled. No weights requested.');
  process.exit(0);
}
const dir = resolve(root, env.WORKFORCE_FACE_MODEL_DIR || 'models');
const wanted = new Set((env.EDGE_FACE_MODELS || 'all').toLowerCase().split(',').map((s) => s.trim()));
const zoo = 'https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models';
const models = [
  ['yunet', `${zoo}/face_detection_yunet/face_detection_yunet_2023mar.onnx`, '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4'],
  ['sface', `${zoo}/face_recognition_sface/face_recognition_sface_2021dec.onnx`, '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79'],
  ['auraface', 'https://huggingface.co/fal/AuraFace-v1/resolve/94ee6ceb788a98a88807db884ae1f00d7e070d23/glintr100.onnx',
    'a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60', 260694151],
];
if ([...wanted].some((k) => !['all', 'sface', 'auraface', 'sface-2021dec', 'auraface-v1'].includes(k))) {
  throw new Error('EDGE_FACE_MODELS must be all, sface, auraface or a comma list');
}
await mkdir(dir, { recursive: true });
for (const [key, url, sha, size] of models) {
  if (key !== 'yunet' && !wanted.has('all') && !wanted.has(key) && !wanted.has(key === 'sface' ? 'sface-2021dec' : 'auraface-v1')) continue;
  const dest = resolve(dir, url.split('/').at(-1));
  const temp = dest + '.' + randomUUID() + '.part';
  async function verified(file) {
    if (!existsSync(file) || (size && (await stat(file)).size !== size)) return false;
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    return digest.digest('hex') === sha;
  }
  try {
    if (!await verified(dest)) {
      if (process.argv.includes('--verify-only')) throw new Error();
      execFileSync(process.platform === 'win32' ? 'curl.exe' : 'curl',
        ['-q', '-fsSL', '--proto', '=https', '--max-time', '480', '--retry', '1', '-o', temp, url], { stdio: 'ignore' });
      if (!await verified(temp)) throw new Error();
      await rename(temp, dest);
    }
    console.log(`Verified ${key} SHA-256 ${sha}`);
  } catch {
    console.error(`Cannot verify ${key}. Check model directory access, disk space and download connectivity.`);
    process.exitCode = 1;
  } finally { await rm(temp, { force: true }); }
}
