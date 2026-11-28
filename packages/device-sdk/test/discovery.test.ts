import { describe, expect, it } from 'vitest';
import { XMLParser } from 'fast-xml-parser';
import {
  buildProbeMessage,
  discover,
  DiscoveryParseError,
  DiscoveryService,
  normalizeEndpointReference,
  NetworkPolicy,
  parseProbeMatches,
  parseScopes,
  WSD_ACTION_PROBE,
} from '../src/index.js';
import { fixture, startFakeWsdResponder } from './helpers/fake-wsd-device.js';

/** Test policy: like production, plus loopback so the fake responder is reachable. */
const testPolicy = NetworkPolicy.default({
  allowedCidrs: ['127.0.0.0/8', '192.168.0.0/16', '10.0.0.0/8'],
  deniedCidrs: ['169.254.169.254/32', '224.0.0.0/4'],
});

describe('Probe message generation', () => {
  it('produces a valid SOAP 1.2 WS-Discovery Probe', () => {
    const xml = buildProbeMessage('urn:uuid:11111111-2222-3333-4444-555555555555', 'dn:NetworkVideoTransmitter');
    const doc = new XMLParser({ ignoreAttributes: false }).parse(xml);
    const env = doc['s:Envelope'];
    expect(env['@_xmlns:s']).toBe('http://www.w3.org/2003/05/soap-envelope');
    expect(env['@_xmlns:dn']).toBe('http://www.onvif.org/ver10/network/wsdl');
    expect(env['s:Header']['a:Action']['#text']).toBe(WSD_ACTION_PROBE);
    expect(env['s:Header']['a:MessageID']).toBe('urn:uuid:11111111-2222-3333-4444-555555555555');
    expect(env['s:Header']['a:To']['#text']).toBe('urn:schemas-xmlsoap-org:ws:2005:04:discovery');
    expect(env['s:Body']['d:Probe']['d:Types']).toBe('dn:NetworkVideoTransmitter');
  });

  it('declares the tds namespace for tds:Device probes', () => {
    const xml = buildProbeMessage('urn:uuid:x', 'tds:Device');
    expect(xml).toContain('xmlns:tds="http://www.onvif.org/ver10/device/wsdl"');
    expect(xml).toContain('<d:Types>tds:Device</d:Types>');
  });

  it('supports an untyped probe and escapes the message id', () => {
    const xml = buildProbeMessage('urn:uuid:<&>', null);
    expect(xml).toContain('<d:Probe></d:Probe>');
    expect(xml).toContain('urn:uuid:&lt;&amp;&gt;');
  });
});

describe('ProbeMatches parsing', () => {
  it('parses a camera response with uuid:, types, scopes and xaddrs', () => {
    const parsed = parseProbeMatches(fixture('discovery/cpplus-camera.xml'));
    expect(parsed.matches).toHaveLength(1);
    const m = parsed.matches[0]!;
    expect(m.endpointReference).toBe('uuid:5f5a69c2-e0ae-504f-829b-00ADDE1D0001');
    expect(m.types).toEqual(['dn:NetworkVideoTransmitter', 'tds:Device']);
    expect(m.xaddrs).toEqual(['http://192.168.1.108/onvif/device_service']);
    expect(m.metadataVersion).toBe(1);
    expect(m.scopes).toContain('onvif://www.onvif.org/Profile/Streaming');
  });

  it('parses scopes carrying a MatchBy attribute and multiple XAddrs', () => {
    const m = parseProbeMatches(fixture('discovery/cpplus-nvr.xml')).matches[0]!;
    expect(m.xaddrs).toHaveLength(2);
    const info = parseScopes(m.scopes);
    expect(info.name).toBe('CP-UVR-0801E1');
    expect(info.profiles).toEqual(['S', 'G']);
    expect(info.types).toContain('Network_Video_Recorder');
    expect(info.location).toBe('New Delhi');
  });

  it('accepts an empty ProbeMatches', () => {
    const xml =
      '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"><s:Body><d:ProbeMatches/></s:Body></s:Envelope>';
    expect(parseProbeMatches(xml).matches).toEqual([]);
  });

  it.each([
    ['truncated XML', '<s:Envelope><s:Body><d:ProbeMatches><d:ProbeMatch>'],
    ['not XML', 'HTTP/1.1 200 OK\r\n\r\nhello'],
    ['empty', ''],
    ['wrong message type', fixture('discovery/hello.xml')],
    ['DTD entity bomb', '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><s:Envelope/>'],
    ['oversize', `<s:Envelope>${'x'.repeat(70_000)}</s:Envelope>`],
  ])('rejects malformed input: %s', (_label, xml) => {
    expect(() => parseProbeMatches(xml)).toThrow(DiscoveryParseError);
  });

  it('normalizes endpoint references for deduplication', () => {
    expect(normalizeEndpointReference('uuid:5F5A69C2-E0AE-504F-829B-00ADDE1D0001')).toBe(
      'urn:uuid:5f5a69c2-e0ae-504f-829b-00adde1d0001',
    );
    expect(normalizeEndpointReference('urn:uuid:5f5a69c2-e0ae-504f-829b-00adde1d0001')).toBe(
      'urn:uuid:5f5a69c2-e0ae-504f-829b-00adde1d0001',
    );
    expect(normalizeEndpointReference('http://cam/epr')).toBe('http://cam/epr');
  });
});

describe('discover() over real UDP sockets (loopback)', () => {
  it('discovers via unicast probe, sends both probe types, validates XAddrs', async () => {
    const responder = await startFakeWsdResponder([fixture('discovery/cpplus-camera.xml')]);
    try {
      const result = await discover(
        { multicast: false, unicastTargets: ['127.0.0.1'], port: responder.port, timeoutMs: 400, repeat: 1 },
        { policy: testPolicy },
      );
      expect(responder.received).toHaveLength(2);
      expect(responder.received.some((p) => p.includes('dn:NetworkVideoTransmitter'))).toBe(true);
      expect(responder.received.some((p) => p.includes('tds:Device'))).toBe(true);
      // Two probes -> two identical answers -> one device.
      expect(result.devices).toHaveLength(1);
      const d = result.devices[0]!;
      expect(d.endpointReference).toBe('urn:uuid:5f5a69c2-e0ae-504f-829b-00adde1d0001');
      expect(d.xaddrs).toEqual(['http://192.168.1.108/onvif/device_service']);
      expect(d.scopeInfo.name).toBe('CP-UNC-TA21PL3');
      expect(d.scopeInfo.profiles).toEqual(['S', 'T']);
      expect(d.sourceAddress).toBe('127.0.0.1');
      expect(result.stats.responses).toBe(2);
      expect(result.warnings).toEqual([]);
    } finally {
      await responder.close();
    }
  });

  it('rejects hostile XAddrs (metadata, loopback, file:, hostnames) but keeps the device visible', async () => {
    const responder = await startFakeWsdResponder([fixture('discovery/hostile-xaddr.xml')]);
    try {
      const result = await discover(
        { multicast: false, unicastTargets: ['127.0.0.1'], port: responder.port, timeoutMs: 400, repeat: 1, probeTypes: ['tds:Device'] },
        // Loopback must be reachable for the fake responder, so the DB port is denied explicitly instead.
        { policy: NetworkPolicy.default({ allowedCidrs: ['127.0.0.0/8'], deniedCidrs: ['169.254.169.254/32'], deniedPorts: [5432] }) },
      );
      const d = result.devices[0]!;
      expect(d.xaddrs).toEqual([]);
      expect(d.rejectedXaddrs.map((r) => r.xaddr)).toEqual([
        'http://169.254.169.254/latest/meta-data',
        'http://127.0.0.1:5432/',
        'file:///etc/passwd',
        'http://internal.corp/onvif',
      ]);
    } finally {
      await responder.close();
    }
  });

  it('counts malformed packets without failing, and still returns good devices', async () => {
    const responder = await startFakeWsdResponder([
      Buffer.from([0xff, 0x00, 0x13]),
      '<s:Envelope><broken',
      fixture('discovery/hello.xml'),
      fixture('discovery/cpplus-nvr.xml'),
    ]);
    try {
      const result = await discover(
        { multicast: false, unicastTargets: ['127.0.0.1'], port: responder.port, timeoutMs: 400, repeat: 1, probeTypes: ['tds:Device'] },
        { policy: testPolicy },
      );
      expect(result.stats.malformed).toBe(3);
      expect(result.devices).toHaveLength(1);
      // IPv6 link-local XAddr is outside the IPv4 allow-list and must be rejected.
      expect(result.devices[0]!.xaddrs).toEqual(['http://192.168.1.50/onvif/device_service']);
      expect(result.devices[0]!.rejectedXaddrs).toHaveLength(1);
    } finally {
      await responder.close();
    }
  });

  it('deduplicates the same device seen on multiple interfaces and merges xaddrs', async () => {
    // Device answers each probe; second answer advertises an extra XAddr.
    let n = 0;
    const camera = fixture('discovery/cpplus-camera.xml');
    const responder = await startFakeWsdResponder(() => {
      n += 1;
      return [n === 1 ? camera : camera.replace('http://192.168.1.108/onvif/device_service', 'http://10.0.0.108/onvif/device_service')];
    });
    try {
      const result = await discover(
        {
          port: responder.port,
          multicastGroup: '127.0.0.1',
          timeoutMs: 500,
          repeat: 1,
          probeTypes: ['dn:NetworkVideoTransmitter'],
        },
        {
          policy: testPolicy,
          listInterfaces: () => [
            { name: 'eth0', address: '127.0.0.1' },
            { name: 'eth1', address: '127.0.0.1' },
          ],
        },
      );
      expect(result.devices).toHaveLength(1);
      const d = result.devices[0]!;
      expect(d.interfaces.sort()).toEqual(['eth0', 'eth1']);
      expect(d.xaddrs.sort()).toEqual(['http://10.0.0.108/onvif/device_service', 'http://192.168.1.108/onvif/device_service']);
      expect(result.interfaces.every((i) => i.status === 'ok')).toBe(true);
    } finally {
      await responder.close();
    }
  });

  it('reports a broken interface without failing the run', async () => {
    const responder = await startFakeWsdResponder([fixture('discovery/cpplus-camera.xml')]);
    try {
      const result = await discover(
        { port: responder.port, multicastGroup: '127.0.0.1', timeoutMs: 400, repeat: 1, probeTypes: ['tds:Device'] },
        {
          policy: testPolicy,
          listInterfaces: () => [
            { name: 'ghost0', address: '203.0.113.77' }, // not assigned to this host -> bind fails
            { name: 'lo-test', address: '127.0.0.1' },
          ],
        },
      );
      const ghost = result.interfaces.find((i) => i.name === 'ghost0')!;
      expect(ghost.status).toBe('error');
      expect(ghost.error).toMatch(/EADDRNOTAVAIL|EINVAL/);
      expect(result.devices).toHaveLength(1);
    } finally {
      await responder.close();
    }
  });

  it('honours the timeout when nothing answers', async () => {
    const start = Date.now();
    const result = await discover(
      { multicast: false, unicastTargets: ['127.0.0.1'], port: 9, timeoutMs: 350, repeat: 1 },
      { policy: testPolicy },
    );
    const elapsed = Date.now() - start;
    expect(result.devices).toEqual([]);
    expect(elapsed).toBeGreaterThanOrEqual(330);
    expect(elapsed).toBeLessThan(1500);
  });

  it('refuses unicast targets outside policy', async () => {
    const result = await discover(
      { multicast: false, unicastTargets: ['169.254.169.254', 'not-an-ip'], timeoutMs: 300 },
      { policy: NetworkPolicy.default(), listInterfaces: () => [] },
    );
    expect(result.warnings).toHaveLength(3); // two rejected targets + no interfaces/targets left
    expect(result.devices).toEqual([]);
  });

  it('coalesces concurrent discovery requests', async () => {
    const responder = await startFakeWsdResponder([fixture('discovery/cpplus-camera.xml')]);
    try {
      const service = new DiscoveryService({ policy: testPolicy });
      const opts = { multicast: false, unicastTargets: ['127.0.0.1'], port: responder.port, timeoutMs: 400, repeat: 1, probeTypes: ['tds:Device' as const] };
      const [a, b] = await Promise.all([service.discover(opts), service.discover(opts)]);
      expect(a).toBe(b);
      expect(responder.received).toHaveLength(1);
      // After completion, a new run is allowed.
      await service.discover(opts);
      expect(responder.received).toHaveLength(2);
    } finally {
      await responder.close();
    }
  });
});

describe('NetworkPolicy', () => {
  const policy = NetworkPolicy.default();
  it.each([
    ['http://192.168.1.10/onvif/device_service', true],
    ['https://10.1.2.3:8443/onvif/device_service', true],
    ['http://100.101.102.103/onvif/device_service', true],
    ['http://169.254.169.254/', false],
    ['http://127.0.0.1/', false],
    ['http://8.8.8.8/', false],
    ['http://camera.local/', false],
    ['ftp://192.168.1.10/', false],
    ['http://[::1]/', false],
    ['not a url', false],
  ])('%s -> %s', (url, ok) => {
    expect(policy.checkUrl(url, 'soap').ok).toBe(ok);
  });
});
