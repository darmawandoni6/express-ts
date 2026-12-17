import type { Request, Response } from 'express';
import { appError, type AppError } from '../../common/errors.js';
import { sendData } from '../../common/response.js';
import { clearRefreshCookie, REFRESH_COOKIE_NAME, setRefreshCookie } from './auth.cookies.js';
import { loginSchema, registerSchema } from './auth.schema.js';
import { loginUser, logoutSession, refreshSession, registerUser } from './auth.service.js';

function getRefreshCookie(req: Request): string | undefined {
  const value: unknown = req.cookies?.[REFRESH_COOKIE_NAME];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export async function register(req: Request, res: Response): Promise<void> {
  const input = registerSchema.parse(req.body);
  const user = await registerUser(input);
  sendData(res, user, 201);
}

export async function login(req: Request, res: Response): Promise<void> {
  const input = loginSchema.parse(req.body);
  const { user, tokens } = await loginUser(input);

  setRefreshCookie(res, tokens.refreshToken, tokens.refreshMaxAgeMs);
  sendData(res, {
    accessToken: tokens.accessToken,
    tokenType: 'Bearer',
    expiresIn: tokens.expiresIn,
    user,
  });
}

export async function refresh(req: Request, res: Response): Promise<void> {
  const token = getRefreshCookie(req);
  if (!token) {
    throw appError(401, 'MISSING_REFRESH_TOKEN', 'Refresh token cookie is missing');
  }

  try {
    const tokens = await refreshSession(token);
    setRefreshCookie(res, tokens.refreshToken, tokens.refreshMaxAgeMs);
    sendData(res, {
      accessToken: tokens.accessToken,
      tokenType: 'Bearer',
      expiresIn: tokens.expiresIn,
    });
  } catch (err) {
    if ((err as AppError).status === 401) {
      clearRefreshCookie(res);
    }
    throw err;
  }
}

export async function logout(req: Request, res: Response): Promise<void> {
  const token = getRefreshCookie(req);
  if (token) {
    await logoutSession(token);
  }
  clearRefreshCookie(res);
  res.status(204).send();
}
