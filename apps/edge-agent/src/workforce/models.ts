import { createHash } from 'node:crypto';
import { existsSync, createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OnnxFaceEngine, type EmbedderSession, type FaceEngine, type OrtModule, type Preprocess } from './face.js';

/**
 * Pinned by SHA-256. The detector and SFace are the official OpenCV Zoo files (github.com/opencv/opencv_zoo, the
 * repository's Git LFS ids; YuNet: MIT, SFace: Apache-2.0). The setup scripts download exactly these.
 */
export const DETECTOR_FILE = { file: 'face_detection_yunet_2023mar.onnx', sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4' } as const;

export interface EmbeddingModelSpec {
  file: string;
  sha256: string;
  /** Length of the fingerprint. */
  dims: number;
  preprocess: Preprocess;
}

/**
 * Face embedding models an organisation can choose between. Fingerprints of different models are not comparable:
 * the server only ever sends fingerprints of the model it asks this agent to use.
 *
 * - sface-2021dec: OpenCV Zoo SFace, 128-d, fed RGB 0..255.
 * - auraface-v1: fal.ai AuraFace v1 (Apache-2.0), ResNet100 ArcFace-style, 512-d, ~261 MB (`glintr100.onnx` from
 *   huggingface.co/fal/AuraFace-v1). Its graph starts with a Conv (no Sub/Mul), input `data` 1x3x112x112, so the
 *   InsightFace rule applies: normalise (x - 127.5) / 127.5.
 */
export const EMBEDDING_MODELS = {
  'sface-2021dec': { file: 'face_recognition_sface_2021dec.onnx', sha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79', dims: 128, preprocess: 'raw255' },
  'auraface-v1': { file: 'glintr100.onnx', sha256: 'a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60', dims: 512, preprocess: 'norm127' },
} as const satisfies Record<string, EmbeddingModelSpec>;
export type EmbeddingModelName = keyof typeof EMBEDDING_MODELS;

export const DEFAULT_EMBEDDING_MODEL: EmbeddingModelName = 'sface-2021dec';
/** The model of agents and organisations that make no choice. */
export const EMBEDDING_MODEL = DEFAULT_EMBEDDING_MODEL;

/** The always-needed detector plus the default embedder (kept for callers that want the baseline set). */
export const FACE_MODEL_FILES = [DETECTOR_FILE, EMBEDDING_MODELS[DEFAULT_EMBEDDING_MODEL]] as const;

export function isEmbeddingModel(name: string): name is EmbeddingModelName {
  return Object.hasOwn(EMBEDDING_MODELS, name);
}

/** Why `model` cannot be loaded from `dir` (file missing), or null. */
export function embeddingModelProblem(dir: string, model: string): string | null {
  if (!isEmbeddingModel(model)) return `unknown face model ${model}; update this agent`;
  const spec = EMBEDDING_MODELS[model];
  return existsSync(path.join(dir, spec.file)) ? null : `face model ${model} not found (${spec.file} is missing from ${dir}); run the setup script`;
}

/** Why faces cannot be processed at all: no detector, or no embedding model present. */
export function faceModelProblem(dir: string): string | null {
  if (!existsSync(path.join(dir, DETECTOR_FILE.file))) return `face model ${DETECTOR_FILE.file} not found in ${dir} (run the setup script)`;
  const models = Object.keys(EMBEDDING_MODELS);
  if (models.every((m) => embeddingModelProblem(dir, m))) return `face model ${models[0]} not found in ${dir} (run the setup script)`;
  return null;
}

async function verified(dir: string, f: { file: string; sha256: string }): Promise<string> {
  const full = path.join(dir, f.file);
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(full)) digest.update(chunk);
  const hash = digest.digest('hex');
  if (hash !== f.sha256) throw new Error(`face model ${f.file}: checksum mismatch. Run the face model setup again`);
  return full;
}

/**
 * The detector is loaded now; embedders are loaded when the engine is asked for one (`setModel`, or the first
 * `embed`), so a machine configured for SFace never reads the 261 MB AuraFace file.
 */
export async function loadFaceEngine(dir: string, threads?: number): Promise<FaceEngine & { setModel(model: string): Promise<void> }> {
  if (!existsSync(path.join(dir, DETECTOR_FILE.file))) throw new Error(`face model ${DETECTOR_FILE.file} not found in ${dir} (run the setup script)`);
  const detectorPath = await verified(dir, DETECTOR_FILE);
  const ort = (await import('onnxruntime-node')) as unknown as OrtModule;
  // CPU today; a GPU execution provider can be added to this list.
  const options = { executionProviders: ['cpu'], intraOpNumThreads: Math.max(1, Math.min(threads ?? 2, 4, os.availableParallelism())), interOpNumThreads: 1, executionMode: 'sequential', graphOptimizationLevel: 'all', logSeverityLevel: 3 };
  const detector = await ort.InferenceSession.create(detectorPath, options);
  const loadEmbedder = async (model: string): Promise<EmbedderSession> => {
    const problem = embeddingModelProblem(dir, model);
    if (problem) throw new Error(problem);
    const spec = EMBEDDING_MODELS[model as EmbeddingModelName];
    const session = await ort.InferenceSession.create(await verified(dir, spec), options);
    return { session, dims: spec.dims, preprocess: spec.preprocess };
  };
  return new OnnxFaceEngine(ort, detector, loadEmbedder, DEFAULT_EMBEDDING_MODEL) as OnnxFaceEngine & { setModel(model: string): Promise<void> };
}
