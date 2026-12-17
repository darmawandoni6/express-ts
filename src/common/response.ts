import type { Response } from 'express';

export function sendData(
  res: Response,
  data: unknown,
  status = 200,
  meta?: Record<string, unknown>,
): void {
  res.status(status).json(meta ? { data, meta } : { data });
}
