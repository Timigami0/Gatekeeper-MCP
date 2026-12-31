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
import { buildServer } from '../server.js';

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
  serveStdio(() => buildServer({ analytics: pools.analytics, app: pools.app, auditKey: config.auditHmacKey, inboxDir: config.approvalInboxDir, logger }, principal), {
    legacy: 'reject',
    transport: new StdioServerTransport(process.stdin, wire, { maxBufferSize: MAX_MESSAGE_BYTES }),
    onerror: report,
  });
  process.stdin.once('end', () => {
    pools.end().catch((error: unknown) => logger.warn('closing the pools failed', { error }));
  });
} catch (error) {
  logger.error('stdio start failed', { error });
  process.exitCode = 1;
}
