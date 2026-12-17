import { appError } from '../../common/errors.js';
import { prisma } from '../../config/prisma.js';
import { toPublicUser, type PublicUser } from './user.schema.js';

export async function getCurrentUser(userId: string): Promise<PublicUser> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) {
    throw appError(401, 'UNAUTHORIZED', 'User no longer exists');
  }
  return toPublicUser(user);
}
