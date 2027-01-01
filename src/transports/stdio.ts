/**
 * The stdio entry, and the only file that writes to stdout. Protocol messages go to the
 * real stdout. Anything else written through process.stdout, by this process or a
 * dependency, is sent to stderr instead.
 */
import { Writable } from 'node:stream';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig, loadStdioPrincipal } from '../config/env.js';
import { createPools } from '../db/pools.js';
import { createLogger } from '../log/logger.js';
import { buildServer, recordUnhandled, type ServerDeps } from '../server.js';
import { createStdioAudit } from './stdioAudit.js';

const MAX_MESSAGE_BYTES = 64 * 1024;
/** The longest shutdown waits for calls in flight, their audit rows and the pools. */
const SHUTDOWN_GRACE_MS = 10_000;

const writeStdout = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
const wire = new Writable({
  write(chunk: Buffer, _encoding, done) {
    writeStdout(chunk, done);
  },
});

const logger = createLogger();

try {
  const config = loadConfig(process.env);
  const principal = loadStdioPrincipal(process.env);
  const pools = createPools(config, logger);

  // Error names only: a parse error message can quote the input.
  const report = (error: Error) => logger.warn('stdio transport error', { name: error.name });
  process.stdout.on('error', report);
  const deps: ServerDeps = {
    analytics: pools.analytics,
    app: pools.app,
    auditKey: config.auditHmacKey,
    inboxDir: config.approvalInboxDir,
    logger,
  };
  // Every message no handler takes is audited. There is no bucket here (SD2).
  const audit = createStdioAudit(
    (method, name) => recordUnhandled(deps, principal, method, name),
    () => {
      // The SDK only pauses stdin, which would keep this process running for good.
      process.stdin.destroy();
      shutdown();
    },
  );
  const transport = new StdioServerTransport(process.stdin, wire, { maxBufferSize: MAX_MESSAGE_BYTES });
  audit.watchWire(transport, process.stdin);
  serveStdio(() => audit.watchServer(buildServer({ ...deps, onCall: audit.taken }, principal)), {
    legacy: 'reject',
    transport,
    onerror: report,
  });
  let closing = false;
  function shutdown(): void {
    if (closing) return;
    closing = true;
    // A database that never answers must not keep the process. The timer itself does not either.
    setTimeout(() => {
      logger.error('shutdown timed out: calls or audit rows may be lost');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS).unref();
    audit
      .drained()
      .then(() => pools.end())
      .catch((error: unknown) => logger.warn('closing the pools failed', { error }));
  }
  process.stdin.once('end', shutdown);
  // Once: a second signal ends the process at once.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      process.stdin.destroy();
      shutdown();
    });
  }
} catch (error) {
  logger.error('stdio start failed', { error });
  process.exitCode = 1;
}
