/**
 * Event contracts shared between services. Treat these like a public API:
 * add optional fields freely, never remove/rename fields without a versioning plan
 * (consumers may be running an older or newer version during a rolling deploy).
 */
export const Topics = {
  orders: 'orders',
  payments: 'payments',
} as const;

export const EventTypes = {
  OrderCreated: 'order.created',
  OrderConfirmed: 'order.confirmed',
  OrderCancelled: 'order.cancelled',
  PaymentSucceeded: 'payment.succeeded',
  PaymentFailed: 'payment.failed',
} as const;

export interface EventEnvelope<T = unknown> {
  /** Unique id of this event. Consumers use it for de-duplication. */
  id: string;
  type: string;
  /** Producing service. */
  source: string;
  occurredAt: string;
  data: T;
  /**
   * W3C trace context (traceparent) of the code that created the event. The outbox relay publishes
   * later, in another context, so we carry it inside the event to keep one trace across the saga.
   */
  traceContext?: Record<string, string>;
}

export interface OrderCreated {
  orderId: string;
  userId: string;
  eventId: string;
  quantity: number;
  amountCents: number;
}

export interface OrderConfirmed {
  orderId: string;
  userId: string;
  eventId: string;
  quantity: number;
  amountCents: number;
}

export type OrderCancelReason = 'payment_failed' | 'catalog_unavailable' | 'stuck_pending' | 'payment_timeout' | 'reservation_failed';

export interface OrderCancelled {
  orderId: string;
  userId: string;
  eventId: string;
  quantity: number;
  reason: OrderCancelReason;
}

export interface PaymentSucceeded {
  paymentId: string;
  orderId: string;
  amountCents: number;
}

export interface PaymentFailed {
  paymentId: string;
  orderId: string;
  reason: string;
}
