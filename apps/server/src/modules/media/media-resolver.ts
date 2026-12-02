import { LocalMediaGateway, type MediaGateway, type MediaMtxClient } from '@unoview/device-sdk';
import type { EdgeHub } from '../edge/edge-hub.js';

/** Resolves the MediaMTX that serves a site: the central one, or the one on the site's edge machine. */
export interface MediaResolver {
  /** The central MediaMTX (local sites). */
  readonly local: MediaGateway;
  forSite(siteId: string): Promise<MediaGateway>;
  /** True when the site's media lives on an edge machine (WebRTC only, no HLS). */
  isRemote(siteId: string): Promise<boolean>;
}

export function createMediaResolver(edge: EdgeHub, central: MediaMtxClient): MediaResolver {
  const local = new LocalMediaGateway(central);
  return {
    local,
    async forSite(siteId) {
      return (await edge.siteMode(siteId)) === 'edge' ? edge.mediaFor(siteId) : local;
    },
    async isRemote(siteId) {
      return (await edge.siteMode(siteId)) === 'edge';
    },
  };
}
