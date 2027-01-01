import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOOPBACK_HOSTNAMES, loadHttpConfig } from '../../src/config/env.js';
import { DROP_SAMPLES, createDropCounter } from '../../src/log/dropCounter.js';
import { createLogger } from '../../src/log/logger.js';

describe('loadHttpConfig', () => {
  it('listens on loopback and serves loopback names when nothing is set', () => {
    for (const env of [{}, { NODE_ENV: 'production', GATEKEEPER_HTTP_HOST: '', GATEKEEPER_HTTP_PORT: '' }]) {
      expect(loadHttpConfig(env)).toEqual({
        host: '127.0.0.1',
        port: 3000,
        allowedHosts: LOOPBACK_HOSTNAMES,
        allowedOrigins: LOOPBACK_HOSTNAMES,
      });
    }
  });

  it('takes another address only with both allowlists', () => {
    const env = { GATEKEEPER_HTTP_HOST: '0.0.0.0' };
    expect(() => loadHttpConfig(env)).toThrow('GATEKEEPER_HTTP_ALLOWED_HOSTS is required');
    expect(() => loadHttpConfig({ ...env, GATEKEEPER_HTTP_ALLOWED_HOSTS: 'gw.internal' })).toThrow(
      'GATEKEEPER_HTTP_ALLOWED_ORIGINS is required',
    );
    expect(
      loadHttpConfig({ ...env, GATEKEEPER_HTTP_ALLOWED_HOSTS: 'GW.internal,[fd00::1]', GATEKEEPER_HTTP_ALLOWED_ORIGINS: 'app.internal' }),
    ).toMatchObject({ allowedHosts: ['gw.internal', '[fd00::1]'], allowedOrigins: ['app.internal'] });
  });

  it.each([
    ['GATEKEEPER_HTTP_HOST', 'localhost'],
    ['GATEKEEPER_HTTP_PORT', '65536'],
    ['GATEKEEPER_HTTP_PORT', '80.5'],
    ['GATEKEEPER_HTTP_PORT', ' 80'],
    ['GATEKEEPER_HTTP_ALLOWED_HOSTS', '*'],
    ['GATEKEEPER_HTTP_ALLOWED_HOSTS', 'localhost:3000'],
    ['GATEKEEPER_HTTP_ALLOWED_HOSTS', 'localhost,'],
    ['GATEKEEPER_HTTP_ALLOWED_ORIGINS', 'http://localhost'],
  ])('refuses %s=%s, in development too', (name, value) => {
    expect(() => loadHttpConfig({ NODE_ENV: 'development', [name]: value })).toThrow(name);
  });
});

describe('drop counter', () => {
  afterEach(() => vi.useRealTimers());

  it('samples each reason, sums once per period and starts over', () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const drops = createDropCounter(createLogger((line) => void lines.push(line)), 1000);
    for (let n = 0; n < 10_000; n += 1) drops.add('unauthorized');
    drops.add('host');
    expect(lines).toHaveLength(DROP_SAMPLES + 1);
    vi.advanceTimersByTime(1000);
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({
      msg: 'dropped requests summary',
      data: { periodMs: 1000, dropped: { unauthorized: 10_000, host: 1 } },
    });
    const after = lines.length;
    vi.advanceTimersByTime(5000);
    expect(lines).toHaveLength(after);
    drops.add('unauthorized');
    drops.stop();
    expect(lines.at(-1)).toContain('"unauthorized":1}');
  });
});
