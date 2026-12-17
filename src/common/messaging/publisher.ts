import type { AmqpConnectionManager, Channel, ChannelWrapper } from 'amqp-connection-manager';
import type { Logger } from 'pino';
import { buildTopology, type EventEnvelope } from './topology.js';

export class EventPublisher {
  private readonly channel: ChannelWrapper;
  private readonly exchange: string;

  constructor(connection: AmqpConnectionManager, prefix: string, logger: Logger) {
    this.exchange = buildTopology(prefix).exchange;
    this.channel = connection.createChannel({
      name: 'events-publisher',
      confirm: true,
      publishTimeout: 5_000,
      setup: async (channel: Channel) => {
        await channel.assertExchange(this.exchange, 'topic', { durable: true });
      },
    });
    this.channel.on('error', (err) => logger.error({ err }, 'Publisher channel error'));
  }

  async publish(envelope: EventEnvelope): Promise<void> {
    const confirmed = await this.channel.publish(
      this.exchange,
      envelope.type,
      Buffer.from(JSON.stringify(envelope)),
      {
        persistent: true,
        contentType: 'application/json',
        messageId: envelope.id,
        type: envelope.type,
        correlationId: envelope.correlationId,
        timestamp: Math.floor(new Date(envelope.occurredAt).getTime() / 1000),
        timeout: 5_000,
      },
    );
    if (!confirmed) {
      throw new Error('RabbitMQ did not confirm published event');
    }
  }

  close(): Promise<void> {
    return this.channel.close();
  }
}
