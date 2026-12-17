import { Router } from 'express';
import { requireAuth } from '../auth/auth.middleware.js';
import { getNotifications } from './notification.controller.js';

export const notificationsRouter = Router();

notificationsRouter.get('/', requireAuth, getNotifications);
