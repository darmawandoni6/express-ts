import { setTimeout as delay } from 'node:timers/promises';
import type { PrismaClient } from '../../generated/prisma/client.js';
import type { Logger } from 'pino';
import type { EventPublisher } from '../messaging/publisher.js';
import type { EventEnvelope } from '../messaging/topology.js';

interface OutboxRow {
  id: string;
  type: string;
  payload: unknown;
  occurred_at: Date;
  correlation_id: string | null;
  attempts: number;
}

interface RelayDependencies {
  prisma: PrismaClient;
  publisher: EventPublisher;
  logger: Logger;
  pollIntervalMs: number;
  batchSize: number;
}

const MAX_BACKOFF_MS = 60_000;

function backoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(attempts - 1, 6));
}

async function relayRow(id: string, deps: RelayDependencies): Promise<boolean> {
  return deps.prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<OutboxRow[]>`
      SELECT id, type, payload, occurred_at, correlation_id, attempts
      FROM outbox_events
      WHERE id = ${id}::uuid AND next_attempt_at <= now()
      FOR UPDATE SKIP LOCKED
    `;
    const row = rows[0];
    if (!row) {
      return false;
    }

    const envelope: EventEnvelope = {
      id: row.id,
      type: row.type,
      version: 1,
      occurredAt: row.occurred_at.toISOString(),
      payload: row.payload,
      ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
    };

    try {
      await deps.publisher.publish(envelope);
      await tx.outboxEvent.delete({ where: { id: row.id } });
    } catch (err) {
      const attempts = row.attempts + 1;
      const message = err instanceof Error ? err.message : String(err);
      await tx.outboxEvent.update({
        where: { id: row.id },
        data: {
          attempts,
          nextAttemptAt: new Date(Date.now() + backoffMs(attempts)),
          lastError: message.slice(0, 1000),
        },
      });
      deps.logger.warn(
        { err, eventId: row.id, attempts },
        'Outbox publish failed; retry scheduled',
      );
    }

    return true;
  });
}

export async function runOutboxRelay(deps: RelayDependencies, signal: AbortSignal): Promise<void> {
  let consecutiveErrors = 0;

  while (!signal.aborted) {
    let processed = 0;

    try {
      const due = await deps.prisma.outboxEvent.findMany({
        where: { nextAttemptAt: { lte: new Date() } },
        orderBy: { createdAt: 'asc' },
        take: deps.batchSize,
        select: { id: true },
      });

      for (const { id } of due) {
        if (signal.aborted) {
          break;
        }
        if (await relayRow(id, deps)) {
          processed += 1;
        }
      }
      consecutiveErrors = 0;
    } catch (err) {
      consecutiveErrors += 1;
      deps.logger.error({ err }, 'Outbox relay iteration failed');
      const backoff = Math.min(30_000, deps.pollIntervalMs * 2 ** Math.min(consecutiveErrors, 5));
      await delay(backoff, undefined, { signal }).catch(() => undefined);
      continue;
    }

    if (processed === 0) {
      await delay(deps.pollIntervalMs, undefined, { signal }).catch(() => undefined);
    }
  }
}
