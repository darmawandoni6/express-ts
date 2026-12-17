import { isUniqueConstraintError } from '../../common/errors.js';
import { NOTIFICATION_CONSUMER, type EventEnvelope } from '../../common/messaging/topology.js';
import { prisma } from '../../config/prisma.js';
import { userRegisteredPayloadSchema, type NotificationDto } from './notification.schema.js';

export async function listNotifications(userId: string, limit: number): Promise<NotificationDto[]> {
  const rows = await prisma.notification.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });

  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function handleUserRegistered(envelope: EventEnvelope): Promise<void> {
  const payload = userRegisteredPayloadSchema.parse(envelope.payload);

  try {
    await prisma.$transaction(async (tx) => {
      await tx.inboxEvent.create({
        data: { eventId: envelope.id, consumer: NOTIFICATION_CONSUMER },
      });
      await tx.notification.create({
        data: {
          userId: payload.userId,
          type: 'welcome',
          title: 'Selamat datang',
          body: `Halo ${payload.name ?? payload.email}, akun kamu berhasil dibuat.`,
        },
      });
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return;
    }
    throw err;
  }
}
