import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';

const ISSUER = 'express-ts';
const AUDIENCE = 'express-ts-api';

export interface AccessClaims {
  sub: string;
  typ: 'access';
}

export interface RefreshClaims {
  sub: string;
  sid: string;
  jti: string;
  typ: 'refresh';
}

function sign(payload: object, secret: string, ttlSeconds: number): string {
  return jwt.sign(payload, secret, {
    expiresIn: ttlSeconds,
    issuer: ISSUER,
    audience: AUDIENCE,
  });
}

export function signAccessToken(userId: string): string {
  return sign({ sub: userId, typ: 'access' }, env.JWT_ACCESS_SECRET, env.ACCESS_TOKEN_TTL_SECONDS);
}

export function signRefreshToken(userId: string, sid: string, jti: string): string {
  return sign(
    { sub: userId, sid, jti, typ: 'refresh' },
    env.JWT_REFRESH_SECRET,
    env.REFRESH_TOKEN_TTL_SECONDS,
  );
}

export function verifyAccessToken(token: string): AccessClaims {
  const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET, {
    issuer: ISSUER,
    audience: AUDIENCE,
  });
  if (typeof decoded === 'string' || decoded.typ !== 'access' || typeof decoded.sub !== 'string') {
    throw new Error('Invalid access token');
  }
  return { sub: decoded.sub, typ: 'access' };
}

export function verifyRefreshToken(token: string): RefreshClaims {
  const decoded = jwt.verify(token, env.JWT_REFRESH_SECRET, {
    issuer: ISSUER,
    audience: AUDIENCE,
  });
  if (
    typeof decoded === 'string' ||
    decoded.typ !== 'refresh' ||
    typeof decoded.sub !== 'string' ||
    typeof decoded.sid !== 'string' ||
    typeof decoded.jti !== 'string'
  ) {
    throw new Error('Invalid refresh token');
  }
  return { sub: decoded.sub, sid: decoded.sid, jti: decoded.jti, typ: 'refresh' };
}
