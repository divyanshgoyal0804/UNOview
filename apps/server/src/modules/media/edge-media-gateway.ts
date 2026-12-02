import { DeviceError, MEDIA_ERROR_PREFIX, MediaMtxError, type MediaGateway, type MediaRpcMethod, type PathConfig, type PathState, type WhepOfferResult } from '@unoview/device-sdk';

/** MediaGateway for a remote site: every call is an RPC to the MediaMTX on the edge machine. */
export class EdgeMediaGateway implements MediaGateway {
  constructor(private readonly call: (method: MediaRpcMethod, params: unknown[]) => Promise<any>) {}

  /** Restore the MediaMTX HTTP status that crossed the RPC boundary as a `MEDIA_<status>` code. */
  private async rpc<T>(method: MediaRpcMethod, ...params: unknown[]): Promise<T> {
    try {
      return (await this.call(method, params)) as T;
    } catch (err) {
      if (err instanceof DeviceError && err.code.startsWith(MEDIA_ERROR_PREFIX)) {
        const status = Number(err.code.slice(MEDIA_ERROR_PREFIX.length));
        if (Number.isInteger(status)) throw new MediaMtxError(status, err.message);
      }
      throw err;
    }
  }

  async upsertPath(name: string, config: PathConfig): Promise<void> {
    await this.rpc('mediaUpsertPath', name, config);
  }
  async deletePath(name: string): Promise<void> {
    await this.rpc('mediaDeletePath', name);
  }
  hasPath(name: string): Promise<boolean> {
    return this.rpc('mediaHasPath', name);
  }
  pathState(name: string): Promise<PathState | null> {
    return this.rpc('mediaPathState', name);
  }
  listConfiguredPaths(): Promise<string[]> {
    return this.rpc('mediaListPaths');
  }
  whepOffer(path: string, sdp: string): Promise<WhepOfferResult> {
    return this.rpc('mediaWhepOffer', path, sdp);
  }
  whepSession(sessionKey: string, method: 'PATCH' | 'DELETE', body?: string, contentType?: string, ifMatch?: string): Promise<number> {
    return this.rpc('mediaWhepSession', sessionKey, method, body, contentType, ifMatch);
  }
}
