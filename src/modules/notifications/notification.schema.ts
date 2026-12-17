import { z } from '../../common/zod.js';

export const listNotificationsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const notificationSchema = z.object({
  id: z.uuid(),
  type: z.string(),
  title: z.string(),
  body: z.string().nullable(),
  readAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

export type NotificationDto = z.infer<typeof notificationSchema>;

export const userRegisteredPayloadSchema = z.object({
  userId: z.uuid(),
  email: z.email(),
  name: z.string().nullable().optional(),
});
