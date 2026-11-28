import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const config = loadConfig();
const built = await buildApp(config);
try {
  const removed = await built.ctx.streams.reconcile();
  if (removed) built.app.log.info({ removed }, 'removed stale media gateway paths');
} catch (err) {
  built.app.log.warn({ err: (err as Error).message }, 'media gateway not reachable at startup; live view will fail until it is');
}
await built.app.listen({ host: config.HOST, port: config.PORT });

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (stopping) return;
    stopping = true;
    built.app.log.info({ sig }, 'shutting down');
    void built.close().then(() => process.exit(0));
  });
}
