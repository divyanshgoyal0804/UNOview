/** An RGB24 frame (row-major, 3 bytes per pixel) with the wall-clock time (ms) it was read. */
export interface Frame {
  width: number;
  height: number;
  data: Uint8Array;
  at: number;
}

export type ObjectType = 'Human' | 'Vehicle';

/** A detection in frame pixel coordinates. */
export interface Detection {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  score: number;
  /** COCO class id. */
  classId: number;
  label: string;
  objectType: ObjectType;
}

/** The detector contract; the real implementation is YOLOX-s on onnxruntime, tests inject fakes. */
export interface Detector {
  detect(frame: Frame): Promise<Detection[]>;
  close?(): Promise<void>;
}

/** Where frames come from (FFmpeg in production). `start` must never throw; failures arrive through `onExit`. */
export interface FrameSource {
  start(handlers: { onFrame(frame: Frame): void; onExit(reason: string): void }): void;
  stop(): void;
}

export type LogFn = (level: 'info' | 'warn' | 'error', msg: string, data?: Record<string, unknown>) => void;
