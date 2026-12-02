import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { Kafka, logLevel, type Consumer, type Producer, type KafkaMessage, type SASLOptions } from 'kafkajs';
import { envBool, envInt, envList, envOptional } from './config';
import type { EventEnvelope } from './contracts';
import type { Logger } from './logger';
import { counter, gauge, histogram } from './metrics';
import { sleep } from './time';

export type { Kafka, Producer, Consumer };

// We use the default (murmur2, Java-compatible) partitioner on purpose.
process.env.KAFKAJS_NO_PARTITIONER_WARNING ??= '1';

// kafkajs warns that idempotent producers should retry forever. We cap retries so a broken broker
// surfaces as an error (the outbox relay keeps the event and tries again later - nothing is lost).
const IGNORED_KAFKA_WARNINGS = [/Limiting retries for the idempotent producer/];

export function createKafka(clientId: string, log: Logger): Kafka {
  const username = envOptional('KAFKA_SASL_USERNAME');
  const sasl: SASLOptions | undefined = username
    ? { mechanism: 'scram-sha-512', username, password: envOptional('KAFKA_SASL_PASSWORD') ?? '' }
    : undefined;
  return new Kafka({
    clientId,
    brokers: envList('KAFKA_BROKERS', ['localhost:9092']),
    ssl: envBool('KAFKA_SSL', false),
    ...(sasl ? { sasl } : {}),
    logLevel: logLevel.WARN,
    logCreator:
      () =>
      ({ level, log: entry }) => {
        const { message, timestamp: _ts, logger: _logger, ...rest } = entry;
        if (IGNORED_KAFKA_WARNINGS.some((re) => re.test(message))) return;
        if (level <= logLevel.ERROR) log.error(rest, `kafka: ${message}`);
        else if (level === logLevel.WARN) log.warn(rest, `kafka: ${message}`);
      },
    retry: { initialRetryTime: 300, retries: 8 },
  });
}

/**
 * Idempotent producer + acks=all: the broker de-duplicates retries of the same batch, and a
 * message is "sent" only when all in-sync replicas have it. Safer, slightly slower.
 */
export async function createProducer(kafka: Kafka): Promise<Producer> {
  const producer = kafka.producer({ idempotent: true, maxInFlightRequests: 1, allowAutoTopicCreation: false });
  await producer.connect();
  return producer;
}

export interface HandlerContext {
  topic: string;
  partition: number;
  offset: string;
  message: KafkaMessage;
  log: Logger;
}

export type EventHandler = (event: EventEnvelope, ctx: HandlerContext) => Promise<void>;

export interface ConsumerOptions {
  kafka: Kafka;
  groupId: string;
  topics: string[];
  log: Logger;
  /** Map of event type -> handler. Unknown types are skipped (forward compatibility). */
  handlers: Record<string, EventHandler>;
  /** Used to publish poison messages to <topic>.dlq after all retries fail. */
  dlqProducer: Producer;
}

export interface RunningConsumer {
  consumer: Consumer;
  stop: () => Promise<void>;
}

/**
 * Runs a consumer group with:
 *  - in-process retries with backoff for transient errors
 *  - a dead letter queue (DLQ) for messages that keep failing, so one bad message
 *    does not block the whole partition forever ("poison pill")
 *  - consumer lag metrics
 * Delivery is AT-LEAST-ONCE: handlers must be idempotent.
 */
const tracer = trace.getTracer('scale-common');

export async function runConsumer(opts: ConsumerOptions): Promise<RunningConsumer> {
  const maxRetries = envInt('KAFKA_HANDLER_MAX_RETRIES', 5);
  const consumed = counter('kafka_messages_consumed_total', 'Kafka messages processed', ['topic', 'type', 'result']);
  const duration = histogram('kafka_handler_duration_seconds', 'Time to handle one Kafka message', ['topic', 'type']);

  const consumer = opts.kafka.consumer({
    groupId: opts.groupId,
    sessionTimeout: 30_000,
    heartbeatInterval: 3_000,
    allowAutoTopicCreation: false,
  });
  await consumer.connect();
  for (const topic of opts.topics) await consumer.subscribe({ topic, fromBeginning: true });

  await consumer.run({
    // How many partitions this process handles in parallel. Inside one partition,
    // messages are processed in order, one at a time.
    partitionsConsumedConcurrently: envInt('KAFKA_PARTITIONS_CONCURRENCY', 3),
    eachMessage: async ({ topic, partition, message, heartbeat }) => {
      let event: EventEnvelope;
      try {
        event = JSON.parse(message.value?.toString() ?? '') as EventEnvelope;
      } catch {
        opts.log.error({ topic, partition, offset: message.offset }, 'invalid JSON, sending to DLQ');
        await sendToDlq(opts.dlqProducer, topic, message, 'invalid_json');
        consumed.inc({ topic, type: 'unknown', result: 'dlq' });
        return;
      }
      const handler = opts.handlers[event.type];
      if (!handler) {
        consumed.inc({ topic, type: event.type, result: 'skipped' });
        return;
      }
      const log = opts.log.child({ eventId: event.id, eventType: event.type, topic, partition, offset: message.offset });
      const end = duration.startTimer({ topic, type: event.type });

      // Continue the trace of the request that produced the event (see EventEnvelope.traceContext),
      // and link to the Kafka "receive" span so both views are connected.
      const parent = event.traceContext ? propagation.extract(ROOT_CONTEXT, event.traceContext) : context.active();
      const kafkaSpan = trace.getSpanContext(context.active());
      const span = tracer.startSpan(
        `handle ${event.type}`,
        {
          kind: SpanKind.CONSUMER,
          attributes: { 'messaging.destination.name': topic, 'messaging.kafka.partition': partition, 'event.id': event.id },
          ...(kafkaSpan ? { links: [{ context: kafkaSpan }] } : {}),
        },
        parent,
      );

      const handleWithRetries = async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            await handler(event, { topic, partition, offset: message.offset, message, log });
            consumed.inc({ topic, type: event.type, result: attempt === 0 ? 'ok' : 'ok_after_retry' });
            return;
          } catch (err) {
            if (attempt >= maxRetries) {
              log.error({ err }, 'handler failed after retries, sending to DLQ');
              await sendToDlq(opts.dlqProducer, topic, message, (err as Error).message);
              consumed.inc({ topic, type: event.type, result: 'dlq' });
              span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
              return;
            }
            const delay = Math.min(5000, 100 * 2 ** attempt);
            log.warn({ err: (err as Error).message, attempt: attempt + 1, delay }, 'handler failed, retrying');
            await sleep(delay);
            await heartbeat();
          }
        }
      };

      try {
        await context.with(trace.setSpan(parent, span), handleWithRetries);
      } finally {
        span.end();
        end();
      }
    },
  });

  const stopLag = startLagMonitor(opts.kafka, opts.groupId, opts.topics, opts.log);
  return {
    consumer,
    stop: async () => {
      stopLag();
      await consumer.disconnect();
    },
  };
}

async function sendToDlq(producer: Producer, topic: string, message: KafkaMessage, reason: string) {
  await producer.send({
    topic: `${topic}.dlq`,
    messages: [
      {
        key: message.key,
        value: message.value,
        headers: { ...message.headers, 'dlq-reason': reason.slice(0, 500), 'dlq-original-offset': message.offset },
      },
    ],
  });
}

/**
 * Consumer lag = latest offset in partition - offset committed by the group.
 * Growing lag means consumers can't keep up -> scale consumers (up to #partitions!) or make handlers faster.
 * In Kubernetes, KEDA can autoscale on this number.
 */
function startLagMonitor(kafka: Kafka, groupId: string, topics: string[], log: Logger): () => void {
  const lagGauge = gauge('kafka_consumer_lag', 'Messages not yet processed by the consumer group', ['group', 'topic', 'partition']);
  const admin = kafka.admin();
  let connected = false;
  const tick = async () => {
    try {
      if (!connected) {
        await admin.connect();
        connected = true;
      }
      for (const topic of topics) {
        const [latest, committed] = await Promise.all([
          admin.fetchTopicOffsets(topic),
          admin.fetchOffsets({ groupId, topics: [topic] }),
        ]);
        const committedByPartition = new Map(committed[0]?.partitions.map((p) => [p.partition, Number(p.offset)]) ?? []);
        for (const p of latest) {
          const high = Number(p.high);
          const done = committedByPartition.get(p.partition) ?? -1;
          const lag = done < 0 ? high - Number(p.low) : Math.max(0, high - done);
          lagGauge.set({ group: groupId, topic, partition: String(p.partition) }, lag);
        }
      }
    } catch (err) {
      log.debug({ err }, 'lag monitor failed');
    }
  };
  const timer = setInterval(() => void tick(), envInt('KAFKA_LAG_INTERVAL_MS', 10_000));
  timer.unref();
  return () => {
    clearInterval(timer);
    void admin.disconnect().catch(() => undefined);
  };
}
