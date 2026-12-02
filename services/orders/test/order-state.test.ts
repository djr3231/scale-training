import { describe, expect, it } from 'vitest';
import { canTransition, isFinal } from '../src/order-state';

describe('order state machine', () => {
  it('allows the happy path', () => {
    expect(canTransition('PENDING', 'RESERVED')).toBe(true);
    expect(canTransition('RESERVED', 'CONFIRMED')).toBe(true);
  });

  it('never moves backwards or out of a final state', () => {
    expect(canTransition('CONFIRMED', 'CANCELLED')).toBe(false);
    expect(canTransition('RESERVED', 'PENDING')).toBe(false);
    expect(canTransition('CANCELLED', 'CONFIRMED')).toBe(false);
    expect(isFinal('CONFIRMED')).toBe(true);
    expect(isFinal('REJECTED')).toBe(true);
    expect(isFinal('RESERVED')).toBe(false);
  });

  it('allows payment failure to cancel a reserved order', () => {
    expect(canTransition('RESERVED', 'CANCELLED')).toBe(true);
  });
});
