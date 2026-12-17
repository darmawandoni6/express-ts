import type { AmqpConnectionManager, Channel, ChannelWrapper } from 'amqp-connection-manager';
import type { ConsumeMessage } from 'amqplib';
import type { Logger } from 'pino';
import {
  assertTopology,
  EVENT_BINDINGS,
  eventEnvelopeSchema,
  MAX_RETRIES,
  type EventEnvelope,
  type Topology,
} from './topology.js';

interface StartConsumerOptions {
  connection: AmqpConnectionManager;
  prefix: string;
  topology: Topology;
  queue: string;
  logger: Logger;
  onEvent: (envelope: EventEnvelope) => Promise<void>;
}

function getRetryCount(message: ConsumeMessage): number {
  const raw = message.properties.headers?.['x-retry-count'];
  const value = typeof raw === 'number' ? raw : Number(raw ?? 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function parseEnvelope(message: ConsumeMessage): EventEnvelope | null {
  try {
    return eventEnvelopeSchema.parse(JSON.parse(message.content.toString('utf8')));
  } catch {
    return null;
  }
}

async function handleMessage(
  message: ConsumeMessage,
  channel: ChannelWrapper,
  options: StartConsumerOptions,
): Promise<void> {
  const { logger, topology, onEvent } = options;
  const envelope = parseEnvelope(message);

  if (!envelope) {
    logger.warn('Discarding malformed event message');
    channel.nack(message, false, false);
    return;
  }

  if (!EVENT_BINDINGS.some((binding) => binding.eventType === envelope.type)) {
    logger.warn({ eventType: envelope.type }, 'Event type has no binding; sending to DLQ');
    channel.nack(message, false, false);
    return;
  }

  try {
    await onEvent(envelope);
    channel.ack(message);
  } catch (err) {
    const retryCount = getRetryCount(message);

    if (retryCount >= MAX_RETRIES) {
      logger.error(
        { err, eventId: envelope.id, eventType: envelope.type, retryCount },
        'Event failed permanently; sending to DLQ',
      );
      channel.nack(message, false, false);
      return;
    }

    const retryQueue = topology.retryQueueName(envelope.type, retryCount);
    try {
      const confirmed = await channel.publish('', retryQueue, message.content, {
        persistent: true,
        contentType: 'application/json',
        messageId: message.properties.messageId ?? envelope.id,
        type: envelope.type,
        headers: {
          ...message.properties.headers,
          'x-retry-count': retryCount + 1,
        },
        timeout: 5_000,
      });
      if (!confirmed) {
        throw new Error('RabbitMQ did not confirm retry publish', { cause: err });
      }
      channel.ack(message);
      logger.warn(
        { err, eventId: envelope.id, eventType: envelope.type, retryCount: retryCount + 1 },
        'Event failed; scheduled retry',
      );
    } catch (publishErr) {
      logger.error(
        { err: publishErr, eventId: envelope.id, eventType: envelope.type },
        'Could not schedule retry; requeueing message',
      );
      channel.nack(message, false, true);
    }
  }
}

export async function startConsumer(
  options: StartConsumerOptions,
): Promise<{ close: () => Promise<void> }> {
  const { connection, prefix, queue, logger } = options;

  const channel = connection.createChannel({
    name: `consumer-${queue}`,
    confirm: true,
    publishTimeout: 5_000,
    setup: async (ch: Channel) => {
      await assertTopology(ch, prefix);
    },
  });

  channel.on('error', (err) => logger.error({ err, queue }, 'Consumer channel error'));

  await channel.waitForConnect();
  await channel.consume(
    queue,
    (message) => {
      if (!message) {
        return;
      }
      void handleMessage(message, channel, options).catch((err: unknown) => {
        logger.error({ err }, 'Unhandled consumer message error');
      });
    },
    { prefetch: 10 },
  );

  return { close: () => channel.close() };
}
