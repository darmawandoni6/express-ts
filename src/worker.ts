import { EventPublisher } from './common/messaging/publisher.js';
import { startConsumer } from './common/messaging/consumer.js';
import { buildTopology, NOTIFICATION_CONSUMER } from './common/messaging/topology.js';
import { runOutboxRelay } from './common/outbox/relay.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { prisma } from './config/prisma.js';
import { connectRabbit } from './config/rabbitmq.js';
import { handleUserRegistered } from './modules/notifications/notification.service.js';

async function main(): Promise<void> {
  const rabbit = connectRabbit();
  const publisher = new EventPublisher(rabbit, env.RABBITMQ_PREFIX, logger);
  const topology = buildTopology(env.RABBITMQ_PREFIX);
  const consumerQueue = topology.queueName(NOTIFICATION_CONSUMER);

  const controller = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    if (!controller.signal.aborted) {
      logger.info({ signal }, 'Worker shutting down');
      controller.abort();
    }
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  const consumer = await startConsumer({
    connection: rabbit,
    prefix: env.RABBITMQ_PREFIX,
    topology,
    queue: consumerQueue,
    logger,
    onEvent: handleUserRegistered,
  });

  logger.info({ queue: consumerQueue }, 'worker ready');

  await runOutboxRelay(
    {
      prisma,
      publisher,
      logger,
      pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
      batchSize: env.OUTBOX_BATCH_SIZE,
    },
    controller.signal,
  );

  await consumer.close();
  await publisher.close();
  await rabbit.close();
  await prisma.$disconnect();
}

main().catch(async (err: unknown) => {
  logger.fatal({ err }, 'Worker failed');
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
