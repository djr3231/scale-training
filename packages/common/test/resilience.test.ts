import { describe, expect, it } from 'vitest';
import { CircuitBreaker, CircuitOpenError, retry } from '../src/resilience';

describe('retry', () => {
  it('retries until success', async () => {
    let calls = 0;
    const result = await retry(
      async () => {
        calls++;
        if (calls < 3) throw new Error('boom');
        return 'ok';
      },
      { retries: 5, baseDelayMs: 1, maxDelayMs: 2 },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
  });

  it('gives up after N retries', async () => {
    let calls = 0;
    await expect(
      retry(async () => {
        calls++;
        throw new Error('boom');
      }, { retries: 2, baseDelayMs: 1, maxDelayMs: 2 }),
    ).rejects.toThrow('boom');
    expect(calls).toBe(3);
  });

  it('does not retry non-retryable errors', async () => {
    let calls = 0;
    await expect(
      retry(async () => {
        calls++;
        throw new Error('400');
      }, { retries: 5, baseDelayMs: 1, maxDelayMs: 2, isRetryable: () => false }),
    ).rejects.toThrow('400');
    expect(calls).toBe(1);
  });
});

describe('CircuitBreaker', () => {
  const fail = () => Promise.reject(new Error('down'));
  const ok = () => Promise.resolve('ok');

  it('opens after consecutive failures and fails fast', async () => {
    let now = 0;
    const cb = new CircuitBreaker({ name: 't1', failureThreshold: 3, openDurationMs: 1000, now: () => now });
    for (let i = 0; i < 3; i++) await expect(cb.exec(fail)).rejects.toThrow('down');
    expect(cb.currentState).toBe('open');
    let called = false;
    await expect(cb.exec(async () => { called = true; return 1; })).rejects.toBeInstanceOf(CircuitOpenError);
    expect(called).toBe(false);
  });

  it('half-opens after the open duration and closes on success', async () => {
    let now = 0;
    const cb = new CircuitBreaker({ name: 't2', failureThreshold: 1, openDurationMs: 1000, now: () => now });
    await expect(cb.exec(fail)).rejects.toThrow();
    now = 1500;
    expect(cb.currentState).toBe('half_open');
    await expect(cb.exec(ok)).resolves.toBe('ok');
    expect(cb.currentState).toBe('closed');
  });

  it('re-opens when the half-open trial fails', async () => {
    let now = 0;
    const cb = new CircuitBreaker({ name: 't3', failureThreshold: 1, openDurationMs: 1000, now: () => now });
    await expect(cb.exec(fail)).rejects.toThrow();
    now = 1500;
    await expect(cb.exec(fail)).rejects.toThrow('down');
    expect(cb.currentState).toBe('open');
  });

  it('ignores errors that are not failures', async () => {
    const cb = new CircuitBreaker({ name: 't4', failureThreshold: 1, openDurationMs: 1000, isFailure: () => false });
    await expect(cb.exec(fail)).rejects.toThrow();
    expect(cb.currentState).toBe('closed');
  });
});
