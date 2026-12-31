/**
 * TLS in front of the plaintext test cluster, so that a CLI subprocess under NODE_ENV=test
 * keeps its production rule: a verified certificate. The certificate is made for this run.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { inject } from 'vitest';

export async function startTlsProxy() {
  const dir = mkdtempSync(join(tmpdir(), 'gk-tls-'));
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  const made = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', key, '-out', cert,
  ]);
  if (made.status !== 0) throw new Error('openssl could not make a certificate');
  const credentials = { key: readFileSync(key), cert: readFileSync(cert) };
  const upstreamPort = inject('cluster').port;
  const open = new Set<Socket>();

  const server = createServer((client) => {
    open.add(client);
    client.on('error', () => {});
    // The driver first sends SSLRequest and waits for 'S' before the handshake.
    client.once('data', () => {
      client.write('S');
      const secure = new TLSSocket(client, { isServer: true, ...credentials });
      const upstream = connect(upstreamPort, '127.0.0.1');
      open.add(upstream);
      secure.on('error', () => upstream.destroy());
      upstream.on('error', () => secure.destroy());
      secure.pipe(upstream).pipe(secure);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    port: (server.address() as AddressInfo).port,
    caFile: cert,
    async stop() {
      for (const socket of open) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
