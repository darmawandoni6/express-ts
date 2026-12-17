import type { Request, Response } from 'express';
import { sendData } from '../../common/response.js';
import { getAuth } from '../auth/auth.middleware.js';
import { getCurrentUser } from './user.service.js';

export async function getMe(req: Request, res: Response): Promise<void> {
  const { userId } = getAuth(req);
  sendData(res, await getCurrentUser(userId));
}
