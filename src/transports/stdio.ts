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
    audit
      .drained()
      .then(() => pools.end())
      .catch((error: unknown) => logger.warn('closing the pools failed', { error }));
  }
  process.stdin.once('end', shutdown);
} catch (error) {
  logger.error('stdio start failed', { error });
  process.exitCode = 1;
}
