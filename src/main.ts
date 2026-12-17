import { createApp } from './app.js';
import { connectRabbit } from './config/rabbitmq.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { prisma } from './config/prisma.js';
import { redis } from './config/redis.js';

async function main(): Promise<void> {
  await prisma.$connect();
  await redis.connect();

  const rabbit = connectRabbit();
  const app = createApp({ rabbit });
  const server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT }, 'API listening');
  });

  let shuttingDown = false;
  async function shutdown(signal: NodeJS.Signals): Promise<void> {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'API shutting down');

    try {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections();
      });
      await rabbit.close();
      if (redis.isOpen) {
        await redis.quit();
      }
      await prisma.$disconnect();
      logger.info('API stopped');
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'API shutdown failed');
      process.exit(1);
    }
  }

  process.once('SIGINT', (signal) => void shutdown(signal));
  process.once('SIGTERM', (signal) => void shutdown(signal));
}

main().catch(async (err: unknown) => {
  logger.fatal({ err }, 'API failed to start');
  await prisma.$disconnect().catch(() => undefined);
  process.exit(1);
});
