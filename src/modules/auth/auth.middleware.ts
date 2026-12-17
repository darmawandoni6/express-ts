import type { Request, RequestHandler } from 'express';
import { appError } from '../../common/errors.js';
import { verifyAccessToken } from '../../common/utils/tokens.js';

export interface AuthContext {
  userId: string;
}

export type AuthedRequest = Request & { auth?: AuthContext };

export function getAuth(req: Request): AuthContext {
  const auth = (req as AuthedRequest).auth;
  if (!auth) {
    throw appError(401, 'UNAUTHORIZED', 'Authentication required');
  }
  return auth;
}

export const requireAuth: RequestHandler = (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    next(appError(401, 'UNAUTHORIZED', 'Missing bearer token'));
    return;
  }

  try {
    const claims = verifyAccessToken(header.slice('Bearer '.length).trim());
    (req as AuthedRequest).auth = { userId: claims.sub };
    next();
  } catch {
    next(appError(401, 'INVALID_TOKEN', 'Invalid or expired access token'));
  }
};
