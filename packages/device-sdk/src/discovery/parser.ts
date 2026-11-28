import { XMLParser } from 'fast-xml-parser';
import type { ScopeInfo } from '../types.js';
import { WSD_ACTION_PROBE_MATCHES } from './messages.js';

/** Max accepted UDP payload. ProbeMatches are small; anything huge is hostile or broken. */
export const MAX_DISCOVERY_PAYLOAD_BYTES = 64 * 1024;

export interface ParsedProbeMatch {
  endpointReference: string | null;
  types: string[];
  scopes: string[];
  xaddrs: string[];
  metadataVersion: number | null;
}

export interface ParsedProbeMatches {
  messageId: string | null;
  relatesTo: string | null;
  matches: ParsedProbeMatch[];
}

export class DiscoveryParseError extends Error {
  override readonly name = 'DiscoveryParseError';
}

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: false,
});

/** Extract text from a node that may be a string or `{ '#text': ..., '@_attr': ... }`. */
function text(node: unknown): string | null {
  if (node === undefined || node === null) return null;
  if (typeof node === 'string') return node.trim();
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (typeof node === 'object' && '#text' in (node as Record<string, unknown>)) {
    return text((node as Record<string, unknown>)['#text']);
  }
  return null;
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function splitList(value: string | null): string[] {
  if (!value) return [];
  return value.split(/\s+/).filter(Boolean);
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Parse a WS-Discovery ProbeMatches message.
 * Throws DiscoveryParseError for anything that is not a well-formed ProbeMatches.
 */
export function parseProbeMatches(payload: Buffer | string): ParsedProbeMatches {
  const size = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.length;
  if (size > MAX_DISCOVERY_PAYLOAD_BYTES) throw new DiscoveryParseError(`payload too large (${size} bytes)`);
  const xml = typeof payload === 'string' ? payload : payload.toString('utf8');
  // No legitimate ProbeMatch carries a DTD. Refuse to avoid entity expansion tricks.
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new DiscoveryParseError('DTD/entity declarations are not allowed');

  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(xml, true) as Record<string, unknown>;
  } catch (err) {
    throw new DiscoveryParseError(`malformed XML: ${(err as Error).message}`);
  }

  const envelope = obj(doc['Envelope']);
  if (!envelope) throw new DiscoveryParseError('missing SOAP Envelope');
  const header = obj(envelope['Header']) ?? {};
  const body = obj(envelope['Body']);
  if (!body) throw new DiscoveryParseError('missing SOAP Body');

  const action = text(header['Action']);
  const probeMatches = body['ProbeMatches'];
  if (probeMatches === undefined) {
    throw new DiscoveryParseError(`not a ProbeMatches message (action=${action ?? 'none'})`);
  }
  if (action && action !== WSD_ACTION_PROBE_MATCHES) {
    // Some firmwares send the right body with a slightly wrong Action; accept the body,
    // but reject obviously different messages (e.g. Hello/Bye/Resolve).
    if (!/ProbeMatches$/i.test(action)) throw new DiscoveryParseError(`unexpected action ${action}`);
  }

  const matches: ParsedProbeMatch[] = [];
  // An empty <ProbeMatches/> parses to "" — valid, zero matches.
  const pmContainer = obj(probeMatches);
  for (const pm of asArray(pmContainer?.['ProbeMatch'])) {
    const m = obj(pm);
    if (!m) continue;
    const epr = obj(m['EndpointReference']);
    const address = text(epr?.['Address']);
    const versionText = text(m['MetadataVersion']);
    const version = versionText !== null && /^\d+$/.test(versionText) ? Number(versionText) : null;
    matches.push({
      endpointReference: address || null,
      types: splitList(text(m['Types'])),
      scopes: splitList(text(m['Scopes'])),
      xaddrs: splitList(text(m['XAddrs'])),
      metadataVersion: version,
    });
  }

  return {
    messageId: text(header['MessageID']),
    relatesTo: text(header['RelatesTo']),
    matches,
  };
}

const PROFILE_ALIASES: Record<string, string> = {
  streaming: 'S',
  s: 'S',
  g: 'G',
  t: 'T',
  m: 'M',
  c: 'C',
  a: 'A',
  d: 'D',
  q: 'Q',
};

function decodeScopeValue(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

/** Decode well-known ONVIF scopes (`onvif://www.onvif.org/<category>/<value>`). */
export function parseScopes(scopes: string[]): ScopeInfo {
  const info: ScopeInfo = { profiles: [], types: [] };
  for (const scope of scopes) {
    const match = /^onvif:\/\/www\.onvif\.org\/([^/]+)\/(.+)$/i.exec(scope);
    if (!match) continue;
    const category = match[1]!.toLowerCase();
    const value = decodeScopeValue(match[2]!);
    switch (category) {
      case 'name':
        info.name ??= value;
        break;
      case 'hardware':
        info.hardware ??= value;
        break;
      case 'location': {
        // location/country/india, location/city/New%20Delhi -> "india, New Delhi"
        const leaf = value.split('/').pop() ?? value;
        info.location = info.location ? `${info.location}, ${leaf}` : leaf;
        break;
      }
      case 'profile': {
        const p = PROFILE_ALIASES[value.toLowerCase()] ?? value;
        if (!info.profiles.includes(p)) info.profiles.push(p);
        break;
      }
      case 'type':
        if (!info.types.includes(value)) info.types.push(value);
        break;
      case 'manufacturer':
      case 'mfr':
        info.manufacturer ??= value;
        break;
      default:
        break;
    }
  }
  return info;
}

/** Canonical dedup key for an endpoint reference. */
export function normalizeEndpointReference(epr: string): string {
  const trimmed = epr.trim();
  const uuid = /^(?:urn:uuid:|uuid:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(trimmed);
  if (uuid) return `urn:uuid:${uuid[1]!.toLowerCase()}`;
  return trimmed;
}
