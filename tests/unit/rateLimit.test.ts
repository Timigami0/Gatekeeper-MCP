/** The pre-auth IP shedder, with an injected clock. The token bucket is an integration test. */
import { describe, expect, it } from 'vitest';
import { IP_LIMIT, MAX_IP_KEYS, createIpShedder } from '../../src/policy/rateLimit.js';

const clock = () => {
  const time = { at: 1000 };
  return { time, shedder: createIpShedder(() => time.at) };
};
const burst = (shedder: ReturnType<typeof createIpShedder>, ip: string, n: number) => {
  const passed = Array.from({ length: n }, () => shedder.allow(ip)).filter(Boolean).length;
  return [passed, n - passed];
};

describe('pre-auth IP shedder', () => {
  it('passes 60 of a burst of 61 and sheds 1, per IP', () => {
    const { shedder } = clock();
    expect(burst(shedder, '10.0.0.1', 61)).toEqual([60, 1]);
    expect(burst(shedder, '10.0.0.2', 1)).toEqual([1, 0]);
  });

  it('keeps a fixed window: nothing returns before 60 s, everything at 60 s', () => {
    const { time, shedder } = clock();
    burst(shedder, 'a', IP_LIMIT);
    time.at += 59_999;
    expect(shedder.allow('a')).toBe(false);
    time.at += 1;
    expect(burst(shedder, 'a', 61)).toEqual([60, 1]);
  });

  it('never holds more than 10000 keys, and evicts the least recently seen', () => {
    const { shedder } = clock();
    expect(MAX_IP_KEYS).toBe(10_000);
    burst(shedder, 'busy', IP_LIMIT);
    burst(shedder, 'idle', IP_LIMIT);
    for (let n = 0; n < MAX_IP_KEYS - 2; n += 1) shedder.allow(`k${n}`);
    expect(shedder.size).toBe(MAX_IP_KEYS);
    // Seen again, although shed, so it outlives `idle`.
    expect(shedder.allow('busy')).toBe(false);
    shedder.allow('one more');
    expect(shedder.size).toBe(MAX_IP_KEYS);
    expect(shedder.allow('busy')).toBe(false);
    expect(shedder.allow('idle')).toBe(true);
    for (let n = 0; n < 500; n += 1) shedder.allow(`more${n}`);
    expect(shedder.size).toBe(MAX_IP_KEYS);
  });

  it('sheds a request without a usable address', () => {
    const { shedder } = clock();
    expect([shedder.allow(''), shedder.allow('x'.repeat(65))]).toEqual([false, false]);
    expect(shedder.size).toBe(0);
  });
});
