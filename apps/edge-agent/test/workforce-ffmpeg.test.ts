import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkFfmpeg, FfmpegFrameSource } from '../src/analytics/ffmpeg.js';
import type { Frame } from '../src/analytics/types.js';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';

describe.skipIf(checkFfmpeg(ffmpeg) !== null)('attendance camera frame width (real FFmpeg)', () => {
  const firstFrame = async (size: string, width: number): Promise<Frame> => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wf-ff-'));
    const file = path.join(dir, 'in.mp4');
    expect(spawnSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=5:duration=1`, '-pix_fmt', 'yuv420p', file]).status).toBe(0);
    const source = new FfmpegFrameSource({ ffmpeg, fps: 2, width, resolveInput: async () => ({ input: file }) });
    try {
      return await new Promise<Frame>((resolve, reject) => source.start({ onFrame: resolve, onExit: (reason) => reject(new Error(reason)) }));
    } finally {
      source.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('scales a large stream down to the configured width', async () => {
    expect(await firstFrame('1920x1080', 1280)).toMatchObject({ width: 1280, height: 720 });
  }, 20_000);
  it('never upscales a small stream', async () => {
    expect(await firstFrame('704x576', 1280)).toMatchObject({ width: 704, height: 576 });
  }, 20_000);
});
