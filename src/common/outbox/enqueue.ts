import { randomUUID } from 'node:crypto';
import type { Prisma } from '../../generated/prisma/client.js';

interface EnqueueEventInput {
  type: string;
  payload: Prisma.InputJsonValue;
  correlationId?: string;
}

export async function enqueueEvent(
  tx: Prisma.TransactionClient,
  input: EnqueueEventInput,
): Promise<string> {
  const id = randomUUID();
  const occurredAt = new Date();

  await tx.outboxEvent.create({
    data: {
      id,
      type: input.type,
      payload: input.payload,
      occurredAt,
      nextAttemptAt: occurredAt,
      correlationId: input.correlationId,
    },
  });

  return id;
}
