import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

export function fixture(name: string): string {
  return readFileSync(path.join(here, '..', 'fixtures', name), 'utf8');
}

export interface FakeResponder {
  port: number;
  received: string[];
  close(): Promise<void>;
}

/**
 * A UDP responder that behaves like a camera answering a unicast WS-Discovery probe:
 * it replies to the sender with each payload (RelatesTo substituted).
 */
export async function startFakeWsdResponder(
  replies: (string | Buffer)[] | ((probe: string) => (string | Buffer)[]),
): Promise<FakeResponder> {
  const socket = dgram.createSocket('udp4');
  const received: string[] = [];
  socket.on('message', (msg, rinfo) => {
    const probe = msg.toString('utf8');
    received.push(probe);
    const messageId = /<a:MessageID>([^<]+)<\/a:MessageID>/.exec(probe)?.[1] ?? '';
    const list = typeof replies === 'function' ? replies(probe) : replies;
    for (const reply of list) {
      const payload = typeof reply === 'string' ? Buffer.from(reply.replace(/__RELATES_TO__/g, messageId)) : reply;
      socket.send(payload, rinfo.port, rinfo.address);
    }
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', () => resolve()));
  return {
    port: socket.address().port,
    received,
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };
}
