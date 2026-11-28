import net from 'node:net';

/**
 * Network policy: the single choke point that decides which addresses the
 * device layer may talk to. It exists to stop SSRF — a malicious device (or a
 * spoofed WS-Discovery ProbeMatch, which is unauthenticated UDP) can advertise
 * an XAddr or stream URI that points at cloud metadata endpoints, localhost
 * admin ports or internal services.
 *
 * Rules:
 *  - only IP literals by default (hostnames would allow DNS rebinding);
 *  - the IP must fall inside an allowed CIDR;
 *  - explicitly denied CIDRs (loopback, metadata, multicast...) always win;
 *  - only expected schemes per purpose (http/https for SOAP, rtsp/rtsps for media).
 */

export interface NetworkPolicyConfig {
  /** CIDRs devices may live in. */
  allowedCidrs: string[];
  /** CIDRs that are never allowed, even when inside an allowed range. */
  deniedCidrs: string[];
  /** Allow DNS hostnames instead of IP literals. Off by default (DNS rebinding). */
  allowHostnames: boolean;
  /** Ports that may never be targeted (e.g. 22, the DB port). */
  deniedPorts: number[];
}

export const DEFAULT_ALLOWED_CIDRS = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  // Carrier-grade NAT range — used by Tailscale for remote prototype setups.
  '100.64.0.0/10',
  // Link-local: many cameras fall back to 169.254.x.x without DHCP.
  '169.254.0.0/16',
];

export const DEFAULT_DENIED_CIDRS = [
  '0.0.0.0/8',
  '127.0.0.0/8',
  '169.254.169.254/32', // cloud instance metadata
  '169.254.170.2/32', // ECS task metadata
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved + broadcast
];

export type UriPurpose = 'soap' | 'media';

const SCHEMES: Record<UriPurpose, string[]> = {
  soap: ['http:', 'https:'],
  media: ['rtsp:', 'rtsps:'],
};

export type PolicyDecision = { ok: true; url: URL; host: string } | { ok: false; reason: string };

function buildBlockList(cidrs: string[]): net.BlockList {
  const list = new net.BlockList();
  for (const cidr of cidrs) {
    const [addr, prefixStr] = cidr.split('/');
    const prefix = Number(prefixStr);
    if (!addr || !Number.isInteger(prefix)) throw new Error(`Invalid CIDR: ${cidr}`);
    const family = net.isIPv6(addr) ? 'ipv6' : 'ipv4';
    if (!net.isIP(addr)) throw new Error(`Invalid CIDR address: ${cidr}`);
    list.addSubnet(addr, prefix, family);
  }
  return list;
}

export class NetworkPolicy {
  private readonly allowed: net.BlockList;
  private readonly denied: net.BlockList;

  constructor(readonly config: NetworkPolicyConfig) {
    this.allowed = buildBlockList(config.allowedCidrs);
    this.denied = buildBlockList(config.deniedCidrs);
  }

  static default(overrides: Partial<NetworkPolicyConfig> = {}): NetworkPolicy {
    return new NetworkPolicy({
      allowedCidrs: DEFAULT_ALLOWED_CIDRS,
      deniedCidrs: DEFAULT_DENIED_CIDRS,
      allowHostnames: false,
      deniedPorts: [],
      ...overrides,
    });
  }

  /** Check a bare IP address. */
  checkAddress(address: string): { ok: true } | { ok: false; reason: string } {
    const family = net.isIP(address);
    if (family === 0) return { ok: false, reason: `not an IP literal: ${address}` };
    const type = family === 6 ? 'ipv6' : 'ipv4';
    if (this.denied.check(address, type)) return { ok: false, reason: `address ${address} is in a denied range` };
    if (!this.allowed.check(address, type)) return { ok: false, reason: `address ${address} is outside allowed device networks` };
    return { ok: true };
  }

  /** Validate a URL for the given purpose. */
  checkUrl(raw: string, purpose: UriPurpose): PolicyDecision {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { ok: false, reason: 'malformed URL' };
    }
    if (!SCHEMES[purpose].includes(url.protocol)) {
      return { ok: false, reason: `scheme ${url.protocol} not allowed for ${purpose}` };
    }
    // URL.hostname keeps brackets for IPv6 literals.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!host) return { ok: false, reason: 'missing host' };
    const port = url.port ? Number(url.port) : undefined;
    if (port !== undefined && this.config.deniedPorts.includes(port)) {
      return { ok: false, reason: `port ${port} is denied` };
    }
    if (net.isIP(host)) {
      const check = this.checkAddress(host);
      if (!check.ok) return check;
    } else if (!this.config.allowHostnames) {
      return { ok: false, reason: `hostnames are not allowed (${host}); use an IP address` };
    }
    return { ok: true, url, host };
  }
}

/**
 * Make a device-returned media URI safe to use:
 *  - must be rtsp/rtsps;
 *  - host is forced to the device host we authenticated against (devices behind
 *    NAT often report an internal address; a malicious one could point
 *    anywhere). The path/query/port are retained;
 *  - embedded userinfo is stripped (credentials are injected later, server-side).
 */
export function normalizeDeviceMediaUri(
  raw: string,
  deviceHost: string,
  policy: NetworkPolicy,
): { uri: string; rewritten: boolean } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`device returned malformed media URI`);
  }
  if (url.protocol !== 'rtsp:' && url.protocol !== 'rtsps:') {
    throw new Error(`device returned unsupported media URI scheme ${url.protocol}`);
  }
  url.username = '';
  url.password = '';
  const originalHost = url.hostname.replace(/^\[|\]$/g, '');
  let rewritten = false;
  if (originalHost !== deviceHost) {
    url.hostname = deviceHost;
    rewritten = true;
  }
  const decision = policy.checkUrl(url.toString(), 'media');
  if (!decision.ok) throw new Error(`media URI rejected by network policy: ${decision.reason}`);
  return { uri: url.toString(), rewritten };
}

/** Inject credentials into an RTSP URI. Only ever call this server/edge-side. */
export function withRtspCredentials(uri: string, username: string, password: string): string {
  const url = new URL(uri);
  url.username = encodeURIComponent(username);
  url.password = encodeURIComponent(password);
  return url.toString();
}

/** Remove credentials from any URL-ish string before logging. */
export function redactUrl(raw: string): string {
  return raw.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, '$1***@');
}
