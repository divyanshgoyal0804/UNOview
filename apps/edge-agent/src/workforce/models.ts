import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OnnxFaceEngine, type FaceEngine, type OrtModule } from './face.js';

/**
 * Official OpenCV Zoo files (github.com/opencv/opencv_zoo), pinned by SHA-256 (the repository's Git LFS ids).
 * YuNet: MIT. SFace: Apache-2.0. The setup scripts download exactly these.
 */
export const FACE_MODEL_FILES = [
  { file: 'face_detection_yunet_2023mar.onnx', sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4' },
  { file: 'face_recognition_sface_2021dec.onnx', sha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79' },
] as const;

/** Must match the server's FACE_MODEL: templates from different models are not comparable. */
export const EMBEDDING_MODEL = 'sface-2021dec';

export function faceModelProblem(dir: string): string | null {
  const missing = FACE_MODEL_FILES.find((m) => !existsSync(path.join(dir, m.file)));
  return missing ? `face model ${missing.file} not found in ${dir} (run the setup script)` : null;
}

export async function loadFaceEngine(dir: string, threads?: number): Promise<FaceEngine> {
  const problem = faceModelProblem(dir);
  if (problem) throw new Error(problem);
  for (const m of FACE_MODEL_FILES) {
    const hash = createHash('sha256').update(readFileSync(path.join(dir, m.file))).digest('hex');
    if (hash !== m.sha256) throw new Error(`face model ${m.file}: checksum mismatch`);
  }
  const ort = (await import('onnxruntime-node')) as unknown as OrtModule;
  // CPU today; a GPU execution provider can be added to this list.
  const options = { executionProviders: ['cpu'], intraOpNumThreads: threads ?? Math.min(2, os.cpus().length), graphOptimizationLevel: 'all', logSeverityLevel: 3 };
  const [detector, embedder] = await Promise.all(FACE_MODEL_FILES.map((m) => ort.InferenceSession.create(path.join(dir, m.file), options)));
  return new OnnxFaceEngine(ort, detector!, embedder!);
}
