import { randomUUID } from 'node:crypto';

/** WS-Discovery 2005/04 (the version ONVIF Core mandates). */
export const WSD_MULTICAST_ADDRESS = '239.255.255.250';
export const WSD_PORT = 3702;
export const WSD_TO = 'urn:schemas-xmlsoap-org:ws:2005:04:discovery';
export const WSD_ACTION_PROBE = 'http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe';
export const WSD_ACTION_PROBE_MATCHES = 'http://schemas.xmlsoap.org/ws/2005/04/discovery/ProbeMatches';

export const NS = {
  soap: 'http://www.w3.org/2003/05/soap-envelope',
  wsa: 'http://schemas.xmlsoap.org/ws/2004/08/addressing',
  wsd: 'http://schemas.xmlsoap.org/ws/2005/04/discovery',
  dn: 'http://www.onvif.org/ver10/network/wsdl',
  tds: 'http://www.onvif.org/ver10/device/wsdl',
} as const;

/**
 * Probe types. ONVIF cameras answer `dn:NetworkVideoTransmitter`; ONVIF Core
 * also requires devices to answer `tds:Device`. Several NVR firmwares only answer
 * one of the two, so the default discovery sends both.
 */
export type ProbeType = 'dn:NetworkVideoTransmitter' | 'tds:Device';

export const DEFAULT_PROBE_TYPES: ProbeType[] = ['dn:NetworkVideoTransmitter', 'tds:Device'];

export function newMessageId(): string {
  return `urn:uuid:${randomUUID()}`;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Build a SOAP 1.2 WS-Discovery Probe.
 * `types` may be empty, which probes for all target services (not recommended:
 * printers, media servers etc. will answer too).
 */
export function buildProbeMessage(messageId: string, types: ProbeType | ProbeType[] | null): string {
  const list = types === null ? [] : Array.isArray(types) ? types : [types];
  const prefixes = new Set(list.map((t) => t.split(':')[0]));
  const nsDecls = [...prefixes]
    .map((p) => {
      const uri = NS[p as keyof typeof NS];
      if (!uri) throw new Error(`Unknown probe type prefix: ${p}`);
      return ` xmlns:${p}="${uri}"`;
    })
    .join('');
  const typesEl = list.length ? `<d:Types>${list.map(xmlEscape).join(' ')}</d:Types>` : '';
  return (
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<s:Envelope xmlns:s="${NS.soap}" xmlns:a="${NS.wsa}" xmlns:d="${NS.wsd}"${nsDecls}>` +
    `<s:Header>` +
    `<a:Action s:mustUnderstand="1">${WSD_ACTION_PROBE}</a:Action>` +
    `<a:MessageID>${xmlEscape(messageId)}</a:MessageID>` +
    `<a:ReplyTo><a:Address>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:Address></a:ReplyTo>` +
    `<a:To s:mustUnderstand="1">${WSD_TO}</a:To>` +
    `</s:Header>` +
    `<s:Body><d:Probe>${typesEl}</d:Probe></s:Body>` +
    `</s:Envelope>`
  );
}
