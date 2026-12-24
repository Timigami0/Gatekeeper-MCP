import type { TestProject } from 'vitest/node';
import { startCluster } from './cluster.js';

declare module 'vitest' {
  export interface ProvidedContext {
    cluster: { port: number; adminUser: string; adminPassword: string };
  }
}

export default function setup(project: TestProject): () => void {
  const { stop, ...connection } = startCluster({
    dir: '/tmp/gatekeeper-pg16',
    port: 55432,
    binDir: process.env['GATEKEEPER_PG_BIN'] ?? '/usr/lib/postgresql/16/bin',
  });
  process.once('exit', stop);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      stop();
      process.exit(1);
    });
  }
  project.provide('cluster', connection);
  return stop;
}
