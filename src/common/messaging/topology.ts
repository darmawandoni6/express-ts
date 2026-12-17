import type { Channel } from 'amqp-connection-manager';
import { z } from '../zod.js';

export const USER_REGISTERED = 'user.registered';
export const NOTIFICATION_CONSUMER = 'notification.user-registered';

export interface EventBinding {
  eventType: string;
  consumer: string;
}

export const EVENT_BINDINGS: EventBinding[] = [
  { eventType: USER_REGISTERED, consumer: NOTIFICATION_CONSUMER },
];

export const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000] as const;
export const MAX_RETRIES = RETRY_DELAYS_MS.length;

export const eventEnvelopeSchema = z.object({
  id: z.uuid(),
  type: z.string().min(1),
  version: z.number().int().positive(),
  occurredAt: z.iso.datetime(),
  payload: z.unknown(),
  correlationId: z.string().optional(),
});

export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;

export interface Topology {
  exchange: string;
  deadLetterExchange: string;
  deadLetterQueue: string;
  queueName: (consumer: string) => string;
  retryQueueName: (eventType: string, retryIndex: number) => string;
}

export function buildTopology(prefix: string): Topology {
  return {
    exchange: `${prefix}.events`,
    deadLetterExchange: `${prefix}.events.dlx`,
    deadLetterQueue: `${prefix}.events.dlq`,
    queueName: (consumer) => `${prefix}.${consumer}`,
    retryQueueName: (eventType, retryIndex) => `${prefix}.retry.${eventType}.${retryIndex + 1}`,
  };
}

export async function assertTopology(channel: Channel, prefix: string): Promise<void> {
  const topology = buildTopology(prefix);

  await channel.assertExchange(topology.exchange, 'topic', { durable: true });
  await channel.assertExchange(topology.deadLetterExchange, 'topic', { durable: true });
  await channel.assertQueue(topology.deadLetterQueue, { durable: true });
  await channel.bindQueue(topology.deadLetterQueue, topology.deadLetterExchange, '#');

  for (const binding of EVENT_BINDINGS) {
    const queue = topology.queueName(binding.consumer);
    await channel.assertQueue(queue, {
      durable: true,
      arguments: { 'x-dead-letter-exchange': topology.deadLetterExchange },
    });
    await channel.bindQueue(queue, topology.exchange, binding.eventType);

    for (const [index, delayMs] of RETRY_DELAYS_MS.entries()) {
      await channel.assertQueue(topology.retryQueueName(binding.eventType, index), {
        durable: true,
        arguments: {
          'x-message-ttl': delayMs,
          'x-dead-letter-exchange': topology.exchange,
          'x-dead-letter-routing-key': binding.eventType,
        },
      });
    }
  }
}
