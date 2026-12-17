import type { Request, Response } from 'express';
import { sendData } from '../../common/response.js';
import { getAuth } from '../auth/auth.middleware.js';
import { listNotificationsQuerySchema } from './notification.schema.js';
import { listNotifications } from './notification.service.js';

export async function getNotifications(req: Request, res: Response): Promise<void> {
  const { limit } = listNotificationsQuerySchema.parse(req.query);
  const { userId } = getAuth(req);
  const notifications = await listNotifications(userId, limit);

  sendData(res, notifications, 200, { count: notifications.length });
}
