import amqp, { type AmqpConnectionManager } from 'amqp-connection-manager';
import { env } from './env.js';
import { logger } from './logger.js';

export function connectRabbit(): AmqpConnectionManager {
  const connection = amqp.connect([env.RABBITMQ_URL], {
    heartbeatIntervalInSeconds: 10,
    reconnectTimeInSeconds: 2,
  });

  connection.on('connect', () => logger.info('RabbitMQ connected'));
  connection.on('disconnect', ({ err }) => logger.warn({ err }, 'RabbitMQ disconnected'));

  return connection;
}
