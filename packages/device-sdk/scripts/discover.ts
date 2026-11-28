/**
 * Real-network WS-Discovery from the command line.
 *   npm run discover -- [--timeout 4000] [--iface en0] [--target 192.168.1.108] [--sweep 192.168.1.0/24] [--no-multicast] [--dump ./captures]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { discover, NetworkPolicy } from '../src/index.js';

const args = process.argv.slice(2);
const opt = (name: string) => {
  const values: string[] = [];
  args.forEach((a, i) => a === `--${name}` && args[i + 1] && values.push(args[i + 1]!));
  return values;
};

const dump = opt('dump')[0];
const result = await discover(
  {
    timeoutMs: Number(opt('timeout')[0] ?? 4000),
    interfaces: opt('iface'),
    unicastTargets: opt('target'),
    unicastSweep: opt('sweep'),
    multicast: !args.includes('--no-multicast'),
  },
  { policy: NetworkPolicy.default() },
);
console.log(JSON.stringify(result, null, 2));
if (dump) {
  mkdirSync(dump, { recursive: true });
  writeFileSync(path.join(dump, `discovery-${Date.now()}.json`), JSON.stringify(result, null, 2));
}
