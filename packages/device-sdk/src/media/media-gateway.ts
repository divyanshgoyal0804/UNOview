import { MediaMtxClient, MediaMtxError, type PathConfig, type PathState } from './mediamtx-client.js';

export interface WhepOfferResult {
  answer: string;
  /** Opaque handle (the MediaMTX session location) used for later PATCH/DELETE. Never sent to browsers. */
  sessionKey: string | null;
  etag: string | null;
  link: string | null;
}

/**
 * The media operations the platform needs from a MediaMTX instance, wherever it runs:
 * beside the central server (local sites) or on an edge machine (remote sites, via RPC).
 * Every argument and result is JSON-serialisable so the interface can cross the edge RPC channel.
 */
export interface MediaGateway {
  upsertPath(name: string, config: PathConfig): Promise<void>;
  deletePath(name: string): Promise<void>;
  hasPath(name: string): Promise<boolean>;
  pathState(name: string): Promise<PathState | null>;
  listConfiguredPaths(): Promise<string[]>;
  whepOffer(path: string, sdp: string): Promise<WhepOfferResult>;
  whepSession(sessionKey: string, method: 'PATCH' | 'DELETE', body?: string, contentType?: string, ifMatch?: string): Promise<number>;
}

/** MediaGateway backed by a MediaMTX reachable over HTTP from this process. */
export class LocalMediaGateway implements MediaGateway {
  constructor(private readonly client: MediaMtxClient) {}

  upsertPath(name: string, config: PathConfig) {
    return this.client.upsertPath(name, config);
  }
  deletePath(name: string) {
    return this.client.deletePath(name);
  }
  hasPath(name: string) {
    return this.client.hasPath(name);
  }
  pathState(name: string) {
    return this.client.pathState(name);
  }
  listConfiguredPaths() {
    return this.client.listConfiguredPaths();
  }
  async whepOffer(path: string, sdp: string): Promise<WhepOfferResult> {
    const r = await this.client.whepOffer(path, sdp);
    return { answer: r.answer, sessionKey: r.location, etag: r.etag, link: r.link };
  }
  whepSession(sessionKey: string, method: 'PATCH' | 'DELETE', body?: string, contentType?: string, ifMatch?: string) {
    return this.client.whepSession(sessionKey, method, body, contentType, ifMatch);
  }
}

export const MEDIA_RPC_METHODS = [
  'mediaUpsertPath',
  'mediaDeletePath',
  'mediaHasPath',
  'mediaPathState',
  'mediaListPaths',
  'mediaWhepOffer',
  'mediaWhepSession',
] as const;
export type MediaRpcMethod = (typeof MEDIA_RPC_METHODS)[number];

/** RPC error code carrying a MediaMTX HTTP status across the edge channel. */
export const MEDIA_ERROR_PREFIX = 'MEDIA_';
export function mediaErrorCode(err: MediaMtxError): string {
  return `${MEDIA_ERROR_PREFIX}${err.status}`;
}

/** Edge-side executor for media RPC requests. */
export async function dispatchMediaRpc(media: MediaGateway, method: MediaRpcMethod, p: unknown[]): Promise<unknown> {
  switch (method) {
    case 'mediaUpsertPath':
      return media.upsertPath(String(p[0]), p[1] as PathConfig);
    case 'mediaDeletePath':
      return media.deletePath(String(p[0]));
    case 'mediaHasPath':
      return media.hasPath(String(p[0]));
    case 'mediaPathState':
      return media.pathState(String(p[0]));
    case 'mediaListPaths':
      return media.listConfiguredPaths();
    case 'mediaWhepOffer':
      return media.whepOffer(String(p[0]), String(p[1]));
    case 'mediaWhepSession': {
      const m = p[1];
      if (m !== 'PATCH' && m !== 'DELETE') throw new MediaMtxError(400, 'invalid WHEP method');
      return media.whepSession(String(p[0]), m, p[2] as string | undefined, p[3] as string | undefined, p[4] as string | undefined);
    }
  }
}
