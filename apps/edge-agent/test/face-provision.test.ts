import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { DETECTOR_FILE, EMBEDDING_MODELS } from '../src/workforce/models.js';

const provision = (dir: string, models: string, enabled = 'true') =>
  spawnSync(process.execPath, ['scripts/edge/provision-face-models.mjs', '--verify-only'], {
    env: { ...process.env, WORKFORCE_FACE_MODEL_DIR: dir, EDGE_FACE_MODELS: models, WORKFORCE_FACE_RECOGNITION: enabled },
    encoding: 'utf8',
  });

it('provisioning respects scoped opt-outs and never replaces a failed verification', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wf-models-'));
  try {
    expect(provision(dir, 'all', 'OFF').status).toBe(0);
    const file = path.join(dir, 'glintr100.onnx');
    writeFileSync(file, 'bad');
    const result = provision(dir, 'auraface');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('auraface');
    expect(result.stderr).not.toContain('sface');
    expect(readFileSync(file, 'utf8')).toBe('bad');
    expect(readdirSync(dir)).toEqual(['glintr100.onnx']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const files = [DETECTOR_FILE, ...Object.values(EMBEDDING_MODELS)];
it.skipIf(!files.every((m) => existsSync(path.join('models', m.file))))('verifies either subset or both in a custom directory without downloading', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wf-verified-'));
  try {
    for (const { file } of files) symlinkSync(path.resolve('models', file), path.join(dir, file));
    const only = provision(dir, 'sface');
    expect(only.status).toBe(0);
    expect(only.stdout).not.toContain('auraface');
    const all = provision(dir, 'all');
    expect(all.status).toBe(0);
    for (const m of files) expect(all.stdout).toContain(m.sha256);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);
