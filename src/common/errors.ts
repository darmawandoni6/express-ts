import createError, { type HttpError } from 'http-errors';

export type AppError = HttpError & { code: string; details?: unknown };

export function appError(
  status: number,
  code: string,
  message?: string,
  details?: unknown,
): AppError {
  return createError(status, message ?? code, { code, details }) as AppError;
}

export function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: unknown }).code === 'P2002'
  );
}
