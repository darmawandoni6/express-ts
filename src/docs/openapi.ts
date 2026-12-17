import { OpenAPIRegistry, OpenApiGeneratorV31 } from '@asteasolutions/zod-to-openapi';
import { z } from '../common/zod.js';
import { loginSchema, registerSchema } from '../modules/auth/auth.schema.js';
import {
  listNotificationsQuerySchema,
  notificationSchema,
} from '../modules/notifications/notification.schema.js';
import { publicUserSchema } from '../modules/users/user.schema.js';

export function buildOpenApiDocument() {
  const registry = new OpenAPIRegistry();

  registry.registerComponent('securitySchemes', 'bearerAuth', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
  });
  registry.registerComponent('securitySchemes', 'refreshCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: 'refreshToken',
  });

  const userSchema = registry.register('User', publicUserSchema);
  const registerBody = registry.register('RegisterBody', registerSchema);
  const loginBody = registry.register('LoginBody', loginSchema);
  const notificationListSchema = registry.register(
    'NotificationList',
    z.object({
      data: z.array(notificationSchema),
      meta: z.object({ count: z.number().int() }),
    }),
  );
  const errorSchema = registry.register(
    'ErrorResponse',
    z.object({
      error: z.object({
        code: z.string(),
        message: z.string(),
        details: z.unknown().optional(),
      }),
      requestId: z.string(),
    }),
  );

  const data = <T extends z.ZodType>(schema: T) => z.object({ data: schema });
  const errorResponse = (description: string) => ({
    description,
    content: { 'application/json': { schema: errorSchema } },
  });
  const bearer = [{ bearerAuth: [] }];
  const refreshCookie = [{ refreshCookie: [] }];

  const tokenResponse = data(
    z.object({
      accessToken: z.string(),
      tokenType: z.literal('Bearer'),
      expiresIn: z.number().int(),
    }),
  );
  const loginResponse = data(
    z.object({
      accessToken: z.string(),
      tokenType: z.literal('Bearer'),
      expiresIn: z.number().int(),
      user: userSchema,
    }),
  );

  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/register',
    tags: ['Auth'],
    summary: 'Register a new user',
    request: {
      body: { required: true, content: { 'application/json': { schema: registerBody } } },
    },
    responses: {
      201: {
        description: 'User registered; emits user.registered via outbox',
        content: { 'application/json': { schema: data(userSchema) } },
      },
      409: errorResponse('Email already registered'),
      422: errorResponse('Validation error'),
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/login',
    tags: ['Auth'],
    summary: 'Login and create a refresh session',
    request: {
      body: { required: true, content: { 'application/json': { schema: loginBody } } },
    },
    responses: {
      200: {
        description: 'Access token in body; refresh token in httpOnly cookie',
        content: { 'application/json': { schema: loginResponse } },
      },
      401: errorResponse('Invalid credentials'),
      422: errorResponse('Validation error'),
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/refresh',
    tags: ['Auth'],
    summary: 'Rotate refresh token and issue a new access token',
    security: refreshCookie,
    responses: {
      200: {
        description: 'Token rotated',
        content: { 'application/json': { schema: tokenResponse } },
      },
      401: errorResponse('Invalid, expired, or reused refresh token'),
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/auth/logout',
    tags: ['Auth'],
    summary: 'Revoke the current refresh session and clear cookie',
    security: refreshCookie,
    responses: {
      204: { description: 'Logged out' },
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/users/me',
    tags: ['Users'],
    summary: 'Get the authenticated user',
    security: bearer,
    responses: {
      200: {
        description: 'Current user',
        content: { 'application/json': { schema: data(userSchema) } },
      },
      401: errorResponse('Unauthorized'),
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/api/v1/uploads',
    tags: ['Uploads'],
    summary: 'Upload an image or PDF (max 5MB by default)',
    security: bearer,
    request: {
      body: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: {
              type: 'object',
              properties: { file: { type: 'string', format: 'binary' } },
              required: ['file'],
            },
          },
        },
      },
    },
    responses: {
      201: {
        description: 'File stored',
        content: {
          'application/json': {
            schema: data(
              z.object({
                filename: z.string(),
                originalName: z.string(),
                mimetype: z.string(),
                size: z.number().int(),
              }),
            ),
          },
        },
      },
      401: errorResponse('Unauthorized'),
      413: errorResponse('File too large'),
      415: errorResponse('Unsupported media type'),
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/uploads/{filename}',
    tags: ['Uploads'],
    summary: 'Download an uploaded file',
    security: bearer,
    request: {
      params: z.object({ filename: z.string() }),
    },
    responses: {
      200: {
        description: 'File contents',
        content: {
          'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
        },
      },
      401: errorResponse('Unauthorized'),
      404: errorResponse('File not found'),
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/api/v1/notifications',
    tags: ['Notifications'],
    summary: 'List notifications for the authenticated user',
    security: bearer,
    request: { query: listNotificationsQuerySchema },
    responses: {
      200: {
        description: 'Notifications, newest first',
        content: { 'application/json': { schema: notificationListSchema } },
      },
      401: errorResponse('Unauthorized'),
      422: errorResponse('Validation error'),
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/health/live',
    tags: ['Health'],
    summary: 'Liveness check',
    responses: {
      200: {
        description: 'Process is alive',
        content: {
          'application/json': {
            schema: data(z.object({ status: z.literal('ok') })),
          },
        },
      },
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/health/ready',
    tags: ['Health'],
    summary: 'Readiness check for Postgres, Redis, and RabbitMQ',
    responses: {
      200: {
        description: 'All dependencies are ready',
        content: {
          'application/json': {
            schema: data(
              z.object({
                status: z.literal('ready'),
                checks: z.object({
                  database: z.literal('ok'),
                  redis: z.literal('ok'),
                  rabbitmq: z.literal('ok'),
                }),
              }),
            ),
          },
        },
      },
      503: errorResponse('One or more dependencies are unavailable'),
    },
  });

  return new OpenApiGeneratorV31(registry.definitions).generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'express-ts API',
      version: '3.0.0',
      description: 'Express + TypeScript service with transactional outbox and RabbitMQ consumers.',
    },
    servers: [{ url: 'http://localhost:4000' }],
  });
}
