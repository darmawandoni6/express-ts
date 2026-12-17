import { createHash, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import { env } from '../../config/env.js';
import { appError, isUniqueConstraintError } from '../../common/errors.js';
import { enqueueEvent } from '../../common/outbox/enqueue.js';
import { USER_REGISTERED } from '../../common/messaging/topology.js';
import {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
  type RefreshClaims,
} from '../../common/utils/tokens.js';
import { prisma } from '../../config/prisma.js';
import { redis } from '../../config/redis.js';
import { toPublicUser, type PublicUser } from '../users/user.schema.js';
import type { LoginInput, RegisterInput } from './auth.schema.js';

export interface TokenSet {
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
  refreshMaxAgeMs: number;
}

interface SessionData {
  userId: string;
  jtiHash: string;
}

function sessionKey(sid: string): string {
  return `auth:session:${sid}`;
}

function hashJti(jti: string): string {
  return createHash('sha256').update(jti).digest('hex');
}

function buildTokenSet(userId: string, sid: string, jti: string): TokenSet {
  return {
    accessToken: signAccessToken(userId),
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
    refreshToken: signRefreshToken(userId, sid, jti),
    refreshMaxAgeMs: env.REFRESH_TOKEN_TTL_SECONDS * 1000,
  };
}

async function createSession(userId: string): Promise<TokenSet> {
  const sid = randomUUID();
  const jti = randomUUID();
  const session: SessionData = { userId, jtiHash: hashJti(jti) };

  await redis.set(sessionKey(sid), JSON.stringify(session), {
    expiration: { type: 'EX', value: env.REFRESH_TOKEN_TTL_SECONDS },
  });

  return buildTokenSet(userId, sid, jti);
}

export async function registerUser(input: RegisterInput): Promise<PublicUser> {
  const passwordHash = await bcrypt.hash(input.password, env.BCRYPT_ROUNDS);

  try {
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          email: input.email,
          passwordHash,
          name: input.name ?? null,
        },
      });

      await enqueueEvent(tx, {
        type: USER_REGISTERED,
        payload: {
          userId: created.id,
          email: created.email,
          name: created.name,
        },
      });

      return created;
    });

    return toPublicUser(user);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw appError(409, 'EMAIL_TAKEN', 'Email is already registered');
    }
    throw err;
  }
}

export async function loginUser(
  input: LoginInput,
): Promise<{ user: PublicUser; tokens: TokenSet }> {
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  const passwordMatches = user ? await bcrypt.compare(input.password, user.passwordHash) : false;

  if (!user || !passwordMatches) {
    throw appError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const tokens = await createSession(user.id);
  return { user: toPublicUser(user), tokens };
}

export async function refreshSession(rawToken: string): Promise<TokenSet> {
  let claims: RefreshClaims;
  try {
    claims = verifyRefreshToken(rawToken);
  } catch {
    throw appError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token is invalid or expired');
  }

  const key = sessionKey(claims.sid);
  const rawSession = await redis.get(key);
  if (!rawSession) {
    throw appError(401, 'INVALID_REFRESH_TOKEN', 'Refresh token is invalid or expired');
  }

  let session: SessionData;
  try {
    session = JSON.parse(rawSession) as SessionData;
  } catch {
    await redis.del(key);
    throw appError(401, 'INVALID_REFRESH_TOKEN', 'Refresh session is corrupted');
  }

  if (session.userId !== claims.sub || session.jtiHash !== hashJti(claims.jti)) {
    await redis.del(key);
    throw appError(401, 'REFRESH_TOKEN_REUSED', 'Refresh token reuse detected; session revoked');
  }

  const nextJti = randomUUID();
  await redis.set(
    key,
    JSON.stringify({ userId: session.userId, jtiHash: hashJti(nextJti) } satisfies SessionData),
    { expiration: { type: 'EX', value: env.REFRESH_TOKEN_TTL_SECONDS } },
  );

  return buildTokenSet(session.userId, claims.sid, nextJti);
}

export async function logoutSession(rawToken: string): Promise<void> {
  try {
    const claims = verifyRefreshToken(rawToken);
    await redis.del(sessionKey(claims.sid));
  } catch {
    // Logout is idempotent: invalid or expired tokens are simply ignored.
  }
}
