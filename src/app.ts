import { randomUUID } from 'node:crypto';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import type { AmqpConnectionManager } from 'amqp-connection-manager';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { prisma } from './config/prisma.js';
import { redis } from './config/redis.js';
import { errorHandler, notFoundHandler } from './common/middlewares/error-handler.js';
import { sendData } from './common/response.js';
import { buildOpenApiDocument } from './docs/openapi.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { notificationsRouter } from './modules/notifications/notification.routes.js';
import { uploadsRouter } from './modules/uploads/upload.routes.js';
import { usersRouter } from './modules/users/user.routes.js';

interface CreateAppOptions {
  rabbit: AmqpConnectionManager;
}

export function createApp({ rabbit }: CreateAppOptions) {
  const app = express();

  app.disable('x-powered-by');
  const secureHeaders = helmet();
  const docsHeaders = helmet({ contentSecurityPolicy: false });
  app.use((req, res, next) => {
    if (req.path === '/docs' || req.path.startsWith('/docs/')) {
      docsHeaders(req, res, next);
      return;
    }
    secureHeaders(req, res, next);
  });
  app.use(
    cors({
      origin: env.CORS_ORIGIN.split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
      credentials: true,
    }),
  );
  app.use(
    pinoHttp({
      logger,
      autoLogging: {
        ignore: (req) => req.url?.startsWith('/health') ?? false,
      },
      genReqId: (req, res) => {
        const header = req.headers['x-request-id'];
        const id =
          typeof header === 'string' && header.length > 0 && header.length <= 128
            ? header
            : randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
    }),
  );
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());

  app.get('/health/live', (_req, res) => {
    sendData(res, { status: 'ok' });
  });

  app.get('/health/ready', async (req, res) => {
    const checks = {
      database: false,
      redis: false,
      rabbitmq: rabbit.isConnected(),
    };

    try {
      await prisma.$queryRaw`SELECT 1`;
      checks.database = true;
    } catch {
      // Reported through checks.
    }

    try {
      checks.redis = (await redis.ping()) === 'PONG';
    } catch {
      // Reported through checks.
    }

    if (!Object.values(checks).every(Boolean)) {
      res.status(503).json({
        error: {
          code: 'NOT_READY',
          message: 'Service dependencies are not ready',
          details: { checks },
        },
        requestId: String(req.id ?? 'unknown'),
      });
      return;
    }

    sendData(res, {
      status: 'ready',
      checks: {
        database: 'ok',
        redis: 'ok',
        rabbitmq: 'ok',
      },
    });
  });

  const openApiDocument = buildOpenApiDocument();
  app.get('/docs/json', (_req, res) => {
    res.json(openApiDocument);
  });
  app.use(
    '/docs',
    swaggerUi.serve,
    swaggerUi.setup(openApiDocument, {
      customSiteTitle: 'express-ts API docs',
      swaggerOptions: { persistAuthorization: true },
    }),
  );

  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/users', usersRouter);
  app.use('/api/v1/uploads', uploadsRouter);
  app.use('/api/v1/notifications', notificationsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
