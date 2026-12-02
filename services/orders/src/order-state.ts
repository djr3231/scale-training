/**
 * Order lifecycle (a small state machine):
 *
 *   PENDING --reserve ok--> RESERVED --payment ok--> CONFIRMED
 *      |                       |
 *      |--sold out--> REJECTED |--payment failed / timeout--> CANCELLED
 *      |--error / stuck------------------------------------> CANCELLED
 *
 * Every transition in SQL is conditional (UPDATE ... WHERE status = <from>), so duplicated or
 * out-of-order events can never move an order backwards.
 */
export type OrderStatus = 'PENDING' | 'RESERVED' | 'CONFIRMED' | 'CANCELLED' | 'REJECTED';

const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING: ['RESERVED', 'REJECTED', 'CANCELLED'],
  RESERVED: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: [],
  CANCELLED: [],
  REJECTED: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isFinal(status: OrderStatus): boolean {
  return TRANSITIONS[status].length === 0;
}
