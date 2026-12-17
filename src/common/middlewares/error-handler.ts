import type { ErrorRequestHandler, RequestHandler } from 'express';
import createError from 'http-errors';
import multer from 'multer';
import { ZodError } from '../zod.js';
import { logger } from '../../config/logger.js';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(
    createError(404, `Route ${req.method} ${req.path} not found`, {
      code: 'ROUTE_NOT_FOUND',
    }),
  );
};

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  const requestId = String(req.id ?? 'unknown');

  if (err instanceof ZodError) {
    res.status(422).json({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: err.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
      requestId,
    });
    return;
  }

  if (err instanceof multer.MulterError) {
    const isTooLarge = err.code === 'LIMIT_FILE_SIZE';
    res.status(isTooLarge ? 413 : 400).json({
      error: {
        code: isTooLarge ? 'FILE_TOO_LARGE' : 'UPLOAD_ERROR',
        message: isTooLarge ? 'Uploaded file is too large' : err.message,
      },
      requestId,
    });
    return;
  }

  const status =
    typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number'
      ? err.status
      : 500;
  const rawCode =
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof err.code === 'string' &&
    /^[A-Z][A-Z0-9_]*$/.test(err.code)
      ? err.code
      : undefined;

  if (status >= 500) {
    const log = req.log ?? logger;
    log.error({ err }, 'Unhandled error');
  }

  const message =
    status >= 500
      ? 'Internal server error'
      : err instanceof Error && err.message
        ? err.message
        : 'Request failed';

  res.status(status).json({
    error: {
      code: status >= 500 ? 'INTERNAL_ERROR' : (rawCode ?? `HTTP_${status}`),
      message,
    },
    requestId,
  });
};
