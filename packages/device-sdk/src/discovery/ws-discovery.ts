import dgram from 'node:dgram';
import net from 'node:net';
import os from 'node:os';
import type { DiscoveredDevice } from '../types.js';
import { NetworkPolicy } from '../security/network-policy.js';
import {
  buildProbeMessage,
  DEFAULT_PROBE_TYPES,
  newMessageId,
  WSD_MULTICAST_ADDRESS,
  WSD_PORT,
  type ProbeType,
} from './messages.js';
import { DiscoveryParseError, normalizeEndpointReference, parseProbeMatches, parseScopes } from './parser.js';

export interface NetworkInterfaceInfo {
  name: string;
  address: string;
}

export interface DiscoveryOptions {
  /** Total listen window in ms. Clamped to [300, 15000]. Default 3000. */
  timeoutMs?: number;
  probeTypes?: ProbeType[];
  /** Restrict to these interface names or IPv4 addresses. Default: all non-internal IPv4. */
  interfaces?: string[];
  /** Send multicast probes. Default true. */
  multicast?: boolean;
  /** Directed (unicast) probes, for networks where multicast does not pass (VPN, routed VLANs). */
  unicastTargets?: string[];
  /**
   * Directed-probe every host of an IPv4 CIDR (prefix >= 22, i.e. at most 1024 hosts).
   * Works where multicast is blocked: VPNs, routed VLANs, OS multicast restrictions.
   */
  unicastSweep?: string[];
  /** Destination port (tests only). Default 3702. */
  port?: number;
  /** Destination group for the per-interface probe (tests only). Default 239.255.255.250. */
  multicastGroup?: string;
  /** Number of times each probe is sent (UDP is lossy). Default 2. */
  repeat?: number;
  /** Multicast TTL. Default 1 (link-local scope). */
  multicastTtl?: number;
  signal?: AbortSignal;
}

export interface InterfaceReport {
  name: string;
  address: string;
  status: 'ok' | 'error';
  error?: string;
  responses: number;
  /** Datagrams sent / failed (unicast sweeps legitimately fail for absent hosts). */
  sent: number;
  sendErrors: number;
}

export interface DiscoveryResult {
  devices: DiscoveredDevice[];
  interfaces: InterfaceReport[];
  stats: {
    responses: number;
    malformed: number;
    /** Responses that were well-formed but rejected (oversize, policy, no identity). */
    rejected: number;
    durationMs: number;
  };
  warnings: string[];
}

export interface DiscoveryDeps {
  policy: NetworkPolicy;
  listInterfaces?: () => NetworkInterfaceInfo[];
  createSocket?: () => dgram.Socket;
  now?: () => Date;
}

export function listIPv4Interfaces(): NetworkInterfaceInfo[] {
  const result: NetworkInterfaceInfo[] = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const addr of addrs ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) result.push({ name, address: addr.address });
    }
  }
  return result;
}

/** Expand an IPv4 CIDR into usable host addresses (network/broadcast excluded). */
export function expandCidr(cidr: string): string[] {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(cidr.trim());
  if (!m || !net.isIPv4(m[1]!)) throw new Error('not an IPv4 CIDR');
  const prefix = Number(m[2]);
  if (prefix < 22 || prefix > 32) throw new Error('prefix must be between /22 and /32');
  const base = m[1]!.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
  const mask = prefix === 32 ? 0xffffffff : (~((1 << (32 - prefix)) - 1)) >>> 0;
  const network = (base & mask) >>> 0;
  const size = 2 ** (32 - prefix);
  const hosts: string[] = [];
  for (let i = 0; i < size; i++) {
    if (size > 2 && (i === 0 || i === size - 1)) continue;
    const ip = (network + i) >>> 0;
    hosts.push([ip >>> 24, (ip >>> 16) & 255, (ip >>> 8) & 255, ip & 255].join('.'));
  }
  return hosts;
}

const MIN_TIMEOUT = 300;
const MAX_TIMEOUT = 15_000;

interface Accumulator {
  device: DiscoveredDevice;
  xaddrSet: Set<string>;
  rejectedSet: Set<string>;
}

/**
 * Run one WS-Discovery round across all selected interfaces.
 * Never throws for per-interface or per-packet problems: those are reported in
 * the result so a single bad NIC or a broken camera cannot break discovery.
 */
export async function discover(options: DiscoveryOptions, deps: DiscoveryDeps): Promise<DiscoveryResult> {
  const started = Date.now();
  const now = deps.now ?? (() => new Date());
  const timeoutMs = Math.min(MAX_TIMEOUT, Math.max(MIN_TIMEOUT, options.timeoutMs ?? 3000));
  const probeTypes = options.probeTypes?.length ? options.probeTypes : DEFAULT_PROBE_TYPES;
  const port = options.port ?? WSD_PORT;
  const repeat = Math.min(4, Math.max(1, options.repeat ?? 2));
  const multicast = options.multicast ?? true;
  const warnings: string[] = [];

  const unicastTargets: string[] = [];
  for (const target of options.unicastTargets ?? []) {
    if (!net.isIPv4(target)) {
      warnings.push(`ignored unicast target ${target}: not an IPv4 address`);
      continue;
    }
    const decision = deps.policy.checkAddress(target);
    if (!decision.ok) {
      warnings.push(`ignored unicast target ${target}: ${decision.reason}`);
      continue;
    }
    unicastTargets.push(target);
  }

  for (const cidr of options.unicastSweep ?? []) {
    try {
      for (const host of expandCidr(cidr)) {
        if (deps.policy.checkAddress(host).ok) unicastTargets.push(host);
      }
    } catch (err) {
      warnings.push(`ignored sweep ${cidr}: ${(err as Error).message}`);
    }
  }

  let interfaces = (deps.listInterfaces ?? listIPv4Interfaces)();
  if (options.interfaces?.length) {
    const wanted = new Set(options.interfaces);
    interfaces = interfaces.filter((i) => wanted.has(i.name) || wanted.has(i.address));
    if (!interfaces.length) warnings.push('no network interface matched the requested filter');
  }
  if (!interfaces.length && !unicastTargets.length) {
    warnings.push('no usable IPv4 network interfaces found');
  }

  // One message per probe type; RelatesTo lets us count stray/unrelated packets.
  const probes = probeTypes.map((type) => {
    const id = newMessageId();
    return { id, xml: Buffer.from(buildProbeMessage(id, type), 'utf8') };
  });
  const ourIds = new Set(probes.map((p) => p.id));

  const devices = new Map<string, Accumulator>();
  const reports: InterfaceReport[] = [];
  const stats = { responses: 0, malformed: 0, rejected: 0, durationMs: 0 };
  let strayRelatesTo = 0;

  const handleMessage = (msg: Buffer, rinfo: dgram.RemoteInfo, report: InterfaceReport) => {
    stats.responses += 1;
    report.responses += 1;
    let parsed;
    try {
      parsed = parseProbeMatches(msg);
    } catch (err) {
      if (err instanceof DiscoveryParseError) stats.malformed += 1;
      else stats.malformed += 1;
      return;
    }
    if (parsed.relatesTo && !ourIds.has(parsed.relatesTo)) strayRelatesTo += 1;
    for (const match of parsed.matches) {
      const accepted: string[] = [];
      const rejected: { xaddr: string; reason: string }[] = [];
      for (const xaddr of match.xaddrs) {
        const decision = deps.policy.checkUrl(xaddr, 'soap');
        if (decision.ok) accepted.push(decision.url.toString());
        else rejected.push({ xaddr, reason: decision.reason });
      }
      const key = match.endpointReference
        ? normalizeEndpointReference(match.endpointReference)
        : accepted[0]
          ? `xaddr:${accepted[0]}`
          : null;
      if (!key) {
        stats.rejected += 1;
        continue;
      }
      const seenAt = now().toISOString();
      let acc = devices.get(key);
      if (!acc) {
        acc = {
          device: {
            endpointReference: key,
            xaddrs: [],
            rejectedXaddrs: [],
            types: [],
            scopes: [],
            scopeInfo: { profiles: [], types: [] },
            metadataVersion: match.metadataVersion,
            sourceAddress: rinfo.address,
            interfaces: [],
            firstSeenAt: seenAt,
            lastSeenAt: seenAt,
          },
          xaddrSet: new Set(),
          rejectedSet: new Set(),
        };
        devices.set(key, acc);
      }
      const d = acc.device;
      d.lastSeenAt = seenAt;
      for (const x of accepted) if (!acc.xaddrSet.has(x)) (acc.xaddrSet.add(x), d.xaddrs.push(x));
      for (const r of rejected) {
        if (!acc.rejectedSet.has(r.xaddr)) (acc.rejectedSet.add(r.xaddr), d.rejectedXaddrs.push(r));
      }
      for (const t of match.types) if (!d.types.includes(t)) d.types.push(t);
      for (const s of match.scopes) if (!d.scopes.includes(s)) d.scopes.push(s);
      if (match.metadataVersion !== null) {
        d.metadataVersion = Math.max(d.metadataVersion ?? 0, match.metadataVersion);
      }
      if (!d.interfaces.includes(report.name)) d.interfaces.push(report.name);
    }
  };

  const sockets: dgram.Socket[] = [];
  const createSocket = deps.createSocket ?? (() => dgram.createSocket({ type: 'udp4', reuseAddr: false }));

  const openSocket = (bindAddress: string | undefined, report: InterfaceReport): Promise<dgram.Socket | null> =>
    new Promise((resolve) => {
      const socket = createSocket();
      let settled = false;
      const fail = (err: Error) => {
        report.status = 'error';
        report.error = (err as NodeJS.ErrnoException).code ?? err.message;
        if (!settled) {
          settled = true;
          try {
            socket.close();
          } catch {
            /* already closed */
          }
          resolve(null);
        }
      };
      socket.on('error', fail);
      socket.on('message', (msg, rinfo) => handleMessage(msg, rinfo, report));
      try {
        socket.bind({ address: bindAddress, port: 0 }, () => {
          settled = true;
          // After bind, errors are send errors: record but keep listening.
          socket.removeListener('error', fail);
          socket.on('error', (err) => {
            report.status = 'error';
            report.error = (err as NodeJS.ErrnoException).code ?? err.message;
          });
          sockets.push(socket);
          resolve(socket);
        });
      } catch (err) {
        fail(err as Error);
      }
    });

  const send = (socket: dgram.Socket, payload: Buffer, address: string, report: InterfaceReport) =>
    new Promise<void>((resolve) => {
      socket.send(payload, port, address, (err) => {
        report.sent += 1;
        if (err) {
          report.sendErrors += 1;
          report.error = (err as NodeJS.ErrnoException).code ?? err.message;
        }
        resolve();
      });
    });

  try {
    const sendPlans: { socket: dgram.Socket; targets: string[]; report: InterfaceReport }[] = [];

    if (multicast) {
      for (const iface of interfaces) {
        const report: InterfaceReport = { name: iface.name, address: iface.address, status: 'ok', responses: 0, sent: 0, sendErrors: 0 };
        reports.push(report);
        const socket = await openSocket(iface.address, report);
        if (!socket) continue;
        try {
          socket.setMulticastInterface(iface.address);
          socket.setMulticastTTL(Math.min(16, Math.max(1, options.multicastTtl ?? 1)));
          socket.setMulticastLoopback(false);
        } catch (err) {
          report.status = 'error';
          report.error = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
          continue;
        }
        sendPlans.push({ socket, targets: [options.multicastGroup ?? WSD_MULTICAST_ADDRESS], report });
      }
    }

    if (unicastTargets.length) {
      const report: InterfaceReport = { name: 'unicast', address: '0.0.0.0', status: 'ok', responses: 0, sent: 0, sendErrors: 0 };
      reports.push(report);
      const socket = await openSocket(undefined, report);
      if (socket) sendPlans.push({ socket, targets: unicastTargets, report });
    }

    const deadline = started + timeoutMs;
    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.max(0, ms));
        options.signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
      });

    for (let round = 0; round < repeat; round++) {
      if (options.signal?.aborted) break;
      await Promise.all(
        sendPlans.flatMap((plan) =>
          plan.targets.flatMap((target) => probes.map((probe) => send(plan.socket, probe.xml, target, plan.report))),
        ),
      );
      // WS-Discovery recommends retransmission after a short random delay (UDP_MIN/MAX_DELAY).
      if (round < repeat - 1) await sleep(Math.min(250, 50 + Math.random() * 200));
    }

    // An interface is only "error" if every datagram failed; partial unicast failures are normal.
    for (const plan of sendPlans) {
      if (plan.report.sent > 0 && plan.report.sendErrors === plan.report.sent) plan.report.status = 'error';
      else if (plan.report.status === 'ok') delete plan.report.error;
    }

    await sleep(deadline - Date.now());
  } finally {
    for (const socket of sockets) {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }
  }

  if (strayRelatesTo) warnings.push(`${strayRelatesTo} response(s) referenced an unknown probe MessageID`);
  stats.durationMs = Date.now() - started;

  const list = [...devices.values()].map((a) => ({ ...a.device, scopeInfo: parseScopes(a.device.scopes) }));
  list.sort((a, b) => a.sourceAddress.localeCompare(b.sourceAddress, undefined, { numeric: true }));
  return { devices: list, interfaces: reports, stats, warnings };
}

/**
 * Serializes discovery: concurrent callers with the same options share one
 * in-flight run instead of flooding the network with probes.
 */
export class DiscoveryService {
  private inFlight = new Map<string, Promise<DiscoveryResult>>();

  constructor(private readonly deps: DiscoveryDeps) {}

  discover(options: DiscoveryOptions = {}): Promise<DiscoveryResult> {
    const { signal: _signal, ...keyed } = options;
    const key = JSON.stringify(keyed);
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const run = discover(options, this.deps).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, run);
    return run;
  }

  get busy(): boolean {
    return this.inFlight.size > 0;
  }
}
