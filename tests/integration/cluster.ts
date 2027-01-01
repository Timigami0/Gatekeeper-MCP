/** A throwaway PostgreSQL 16 cluster on 127.0.0.1. Any failure to start is BLOCKED. */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chownSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ClusterOptions {
  readonly dir: string;
  readonly port: number;
  readonly binDir: string;
  /** Added to the environment of initdb and the server, such as LOCPATH. */
  readonly env?: Record<string, string>;
}

export interface Cluster {
  readonly port: number;
  readonly adminUser: string;
  readonly adminPassword: string;
  stop(): void;
}

const ADMIN_USER = 'gk_admin';
// initdb and the server refuse to run as root.
const isRoot = process.getuid?.() === 0;

function run(command: string, args: string[], env: Record<string, string> = {}): string {
  const [file, argv] = isRoot
    ? ['runuser', ['-u', 'postgres', '--', command, ...args]]
    : [command, args];
  const result = spawnSync(file, argv, { cwd: '/', encoding: 'utf8', timeout: 90_000, env: { ...process.env, ...env } });
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${result.error?.message ?? `${result.stderr}${result.stdout}`}`);
  }
  return result.stdout;
}

function postgresId(flag: '-u' | '-g'): number {
  const result = spawnSync('id', [flag, 'postgres'], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('there is no postgres OS user');
  return Number(result.stdout.trim());
}

export function startCluster({ dir, port, binDir, env }: ClusterOptions): Cluster {
  // Creating the directory is what makes it ours: an existing one is never used or removed.
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    throw new Error(`BLOCKED: cannot create ${dir}; an existing directory is never reused or deleted`, {
      cause: error,
    });
  }
  const data = join(dir, 'data');
  const pgCtl = join(binDir, 'pg_ctl');
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    try {
      run(pgCtl, ['-D', data, '-m', 'immediate', '-w', 'stop']);
    } catch {
      // Not running. Removing the data directory also makes a stray server shut down.
    }
    rmSync(dir, { recursive: true, force: true });
  };

  try {
    const version = run(join(binDir, 'postgres'), ['--version']);
    if (!/\) 16\./.test(version)) throw new Error(`PostgreSQL 16 is required, found ${version.trim()}`);
    const adminPassword = randomBytes(24).toString('hex');
    const passwordFile = join(dir, 'pwfile');
    writeFileSync(passwordFile, adminPassword, { mode: 0o600 });
    if (isRoot) {
      const uid = postgresId('-u');
      const gid = postgresId('-g');
      chownSync(dir, uid, gid);
      chownSync(passwordFile, uid, gid);
    }
    run(join(binDir, 'initdb'), [
      '-D', data, '-U', ADMIN_USER, `--pwfile=${passwordFile}`,
      '--auth=scram-sha-256', '--encoding=UTF8', '--locale=C',
    ], env);
    rmSync(passwordFile);
    run(pgCtl, [
      '-D', data, '-l', join(dir, 'server.log'), '-w', '-t', '60',
      '-o', `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off`,
      'start',
    ], env);
    return { port, adminUser: ADMIN_USER, adminPassword, stop };
  } catch (error) {
    // Read before stop() removes it: pg_ctl only says "Examine the log output."
    const logFile = join(dir, 'server.log');
    const log = existsSync(logFile) ? `\nserver log:\n${readFileSync(logFile, 'utf8').slice(-4000)}` : '';
    stop();
    throw new Error(`BLOCKED: cannot start PostgreSQL 16: ${(error as Error).message}${log}`, { cause: error });
  }
}
