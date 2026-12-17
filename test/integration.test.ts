import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import amqp from 'amqplib';
import dotenv from 'dotenv';
import { Client } from 'pg';
import { createClient } from 'redis';
import {
  buildTopology,
  EVENT_BINDINGS,
  NOTIFICATION_CONSUMER,
  RETRY_DELAYS_MS,
} from '../src/common/messaging/topology.js';

dotenv.config({ quiet: true });

const TEST_DB_NAME = 'express_ts_test';

interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
  requestId: string;
}

interface UserBody {
  id: string;
  email: string;
  name: string | null;
  createdAt: string;
}

interface TokenBody {
  accessToken: string;
  tokenType: string;
  expiresIn: number;
}

interface LoginBody extends TokenBody {
  user: UserBody;
}

interface NotificationBody {
  id: string;
  type: string;
  title: string;
  body: string | null;
  readAt: string | null;
  createdAt: string;
}

interface UploadBody {
  filename: string;
  originalName: string;
  mimetype: string;
  size: number;
}

function databaseUrl(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

function redisDbUrl(url: string, database: number): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

let apiProcess: ChildProcess | undefined;
let workerProcess: ChildProcess | undefined;
let apiLogs = '';
let workerLogs = '';
let baseUrl = '';
let testDbUrl = '';
let uploadDir = '';
let prefix = '';
const originalEnv = process.env;
let testEnv: NodeJS.ProcessEnv = {};

async function waitFor(condition: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (condition()) {
      return;
    }
    if (
      (apiProcess && apiProcess.exitCode !== null) ||
      (workerProcess && workerProcess.exitCode !== null)
    ) {
      break;
    }
    await sleep(50);
  }
  throw new Error(
    `Timeout waiting for ${label}\n--- API logs ---\n${apiLogs}\n--- Worker logs ---\n${workerLogs}`,
  );
}

async function waitForApiReady(): Promise<void> {
  const startedAt = Date.now();
  let lastStatus = 0;
  while (Date.now() - startedAt < 20_000) {
    try {
      const res = await fetch(`${baseUrl}/health/ready`);
      lastStatus = res.status;
      if (res.status === 200) {
        return;
      }
    } catch {
      // API not listening yet.
    }
    await sleep(100);
  }
  throw new Error(
    `API did not become ready (last status ${lastStatus})\n--- API logs ---\n${apiLogs}\n--- Worker logs ---\n${workerLogs}`,
  );
}

function refreshCookieFrom(res: Response): string {
  const cookies = res.headers.getSetCookie();
  const cookie = cookies.find((value) => value.startsWith('refreshToken='));
  assert.ok(cookie, 'refreshToken Set-Cookie header expected');
  return cookie.split(';')[0] ?? '';
}

async function api<T>(path: string, init: RequestInit = {}): Promise<{ res: Response; body: T }> {
  const res = await fetch(`${baseUrl}${path}`, init);
  const body = res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  return { res, body };
}

async function cleanupRabbitTopology(): Promise<void> {
  const topology = buildTopology(prefix);
  const connection = await amqp.connect(testEnv.RABBITMQ_URL ?? '');
  try {
    const channel = await connection.createChannel();
    const queues = [
      topology.deadLetterQueue,
      ...EVENT_BINDINGS.flatMap((binding) => [
        topology.queueName(binding.consumer),
        ...RETRY_DELAYS_MS.map((_, index) => topology.retryQueueName(binding.eventType, index)),
      ]),
    ];
    for (const queue of queues) {
      await channel.deleteQueue(queue).catch(() => undefined);
    }
    await channel.deleteExchange(topology.deadLetterExchange).catch(() => undefined);
    await channel.deleteExchange(topology.exchange).catch(() => undefined);
    await channel.close();
  } finally {
    await connection.close();
  }
}

before(async () => {
  const sourceUrl =
    process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5433/express_ts';
  const adminUrl = databaseUrl(sourceUrl, 'postgres');
  testDbUrl = databaseUrl(sourceUrl, TEST_DB_NAME);
  const redisUrl = redisDbUrl(process.env.REDIS_URL ?? 'redis://localhost:6379/0', 1);
  const rabbitUrl = process.env.RABBITMQ_URL ?? 'amqp://guest:guest@localhost:5672';
  prefix = `test-${randomUUID().slice(0, 8)}`;
  uploadDir = await mkdtemp(join(tmpdir(), 'express-ts-uploads-'));

  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  const existing = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
    TEST_DB_NAME,
  ]);
  if (existing.rowCount === 0) {
    await admin.query(`CREATE DATABASE "${TEST_DB_NAME}"`);
  }
  await admin.end();

  execFileSync(join(process.cwd(), 'node_modules', '.bin', 'prisma'), ['migrate', 'deploy'], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: testDbUrl },
    stdio: 'pipe',
  });

  const db = new Client({ connectionString: testDbUrl });
  await db.connect();
  await db.query('TRUNCATE TABLE notifications, inbox_events, outbox_events, users CASCADE');
  await db.end();

  const redis = createClient({ url: redisUrl });
  await redis.connect();
  await redis.flushDb();
  await redis.quit();

  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  testEnv = {
    ...process.env,
    NODE_ENV: 'test',
    PORT: String(port),
    LOG_LEVEL: 'warn',
    DATABASE_URL: testDbUrl,
    REDIS_URL: redisUrl,
    RABBITMQ_URL: rabbitUrl,
    RABBITMQ_PREFIX: prefix,
    JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET ?? 'test-access-secret-0123456789abcdef',
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET ?? 'test-refresh-secret-0123456789abcdef',
    CORS_ORIGIN: 'http://localhost:3000',
    UPLOAD_DIR: uploadDir,
    MAX_UPLOAD_BYTES: '5242880',
    BCRYPT_ROUNDS: '4',
    OUTBOX_POLL_INTERVAL_MS: '100',
    OUTBOX_BATCH_SIZE: '10',
  };

  workerProcess = spawn(process.execPath, ['--import', 'tsx', 'src/worker.ts'], {
    cwd: process.cwd(),
    env: { ...testEnv, LOG_LEVEL: 'info' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  workerProcess.stdout?.on('data', (chunk: Buffer) => {
    workerLogs += chunk.toString();
  });
  workerProcess.stderr?.on('data', (chunk: Buffer) => {
    workerLogs += chunk.toString();
  });

  await waitFor(() => workerLogs.includes('worker ready'), 'worker ready');

  apiProcess = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], {
    cwd: process.cwd(),
    env: testEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  apiProcess.stdout?.on('data', (chunk: Buffer) => {
    apiLogs += chunk.toString();
  });
  apiProcess.stderr?.on('data', (chunk: Buffer) => {
    apiLogs += chunk.toString();
  });

  await waitForApiReady();
});

after(async () => {
  process.env = originalEnv;

  for (const child of [apiProcess, workerProcess]) {
    if (!child) {
      continue;
    }
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      if (!(await waitForExit(child, 5_000))) {
        child.kill('SIGKILL');
        await waitForExit(child, 2_000);
      }
    }
  }

  if (prefix) {
    await cleanupRabbitTopology().catch(() => undefined);
  }
  if (uploadDir) {
    await rm(uploadDir, { recursive: true, force: true });
  }
});

test('auth, uploads, docs, and user.registered event flow', async (t) => {
  const email = `User-${randomUUID().slice(0, 8)}@Example.com`;
  const password = 'password123';
  const normalizedEmail = email.toLowerCase();
  let userId = '';
  let accessToken = '';
  let currentRefreshCookie = '';

  await t.test('health live + request id echo', async () => {
    const { res, body } = await api<{ data: { status: string } }>('/health/live', {
      headers: { 'x-request-id': 'test-request-1' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-request-id'), 'test-request-1');
    assert.equal(body.data.status, 'ok');
  });

  await t.test('register validates input and persists user + outbox in one flow', async () => {
    const invalid = await api<ErrorBody>('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email', password: 'short' }),
    });
    assert.equal(invalid.res.status, 422);
    assert.equal(invalid.body.error.code, 'VALIDATION_ERROR');

    const created = await api<{ data: UserBody }>('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, name: 'Budi' }),
    });
    assert.equal(created.res.status, 201);
    assert.equal(created.body.data.email, normalizedEmail);
    assert.equal(created.body.data.name, 'Budi');
    assert.equal('passwordHash' in created.body.data, false);
    userId = created.body.data.id;

    const duplicate = await api<ErrorBody>('/api/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: normalizedEmail, password }),
    });
    assert.equal(duplicate.res.status, 409);
    assert.equal(duplicate.body.error.code, 'EMAIL_TAKEN');
  });

  await t.test('login issues access token + httpOnly refresh cookie', async () => {
    const wrong = await api<ErrorBody>('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: normalizedEmail, password: 'wrong-password' }),
    });
    assert.equal(wrong.res.status, 401);
    assert.equal(wrong.body.error.code, 'INVALID_CREDENTIALS');

    const { res, body } = await api<{ data: LoginBody }>('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: email.toUpperCase(), password }),
    });
    assert.equal(res.status, 200);
    assert.equal(body.data.tokenType, 'Bearer');
    assert.ok(body.data.accessToken.split('.').length === 3);
    assert.equal(body.data.user.id, userId);

    const setCookie = res.headers.getSetCookie().find((value) => value.startsWith('refreshToken='));
    assert.ok(setCookie);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Path=\/api\/v1\/auth/i);

    accessToken = body.data.accessToken;
    currentRefreshCookie = refreshCookieFrom(res);
  });

  await t.test('protected route requires valid bearer access token', async () => {
    const missing = await api<ErrorBody>('/api/v1/users/me');
    assert.equal(missing.res.status, 401);
    assert.equal(missing.body.error.code, 'UNAUTHORIZED');

    const refreshAsAccess = await api<ErrorBody>('/api/v1/users/me', {
      headers: { authorization: `Bearer ${currentRefreshCookie.split('=')[1] ?? ''}` },
    });
    assert.equal(refreshAsAccess.res.status, 401);
    assert.equal(refreshAsAccess.body.error.code, 'INVALID_TOKEN');

    const me = await api<{ data: UserBody }>('/api/v1/users/me', {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(me.res.status, 200);
    assert.equal(me.body.data.email, normalizedEmail);
  });

  await t.test('refresh rotates token and reuse revokes the session', async () => {
    const firstRefresh = await api<{ data: TokenBody }>('/api/v1/auth/refresh', {
      method: 'POST',
      headers: { cookie: currentRefreshCookie },
    });
    assert.equal(firstRefresh.res.status, 200);
    assert.ok(firstRefresh.body.data.accessToken.length > 20);
    const rotatedCookie = refreshCookieFrom(firstRefresh.res);
    assert.notEqual(rotatedCookie, currentRefreshCookie);

    const reused = await api<ErrorBody>('/api/v1/auth/refresh', {
      method: 'POST',
      headers: { cookie: currentRefreshCookie },
    });
    assert.equal(reused.res.status, 401);
    assert.equal(reused.body.error.code, 'REFRESH_TOKEN_REUSED');

    const afterReuse = await api<ErrorBody>('/api/v1/auth/refresh', {
      method: 'POST',
      headers: { cookie: rotatedCookie },
    });
    assert.equal(afterReuse.res.status, 401);
    assert.equal(afterReuse.body.error.code, 'INVALID_REFRESH_TOKEN');

    const loginAgain = await api<{ data: LoginBody }>('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: normalizedEmail, password }),
    });
    assert.equal(loginAgain.res.status, 200);
    accessToken = loginAgain.body.data.accessToken;
    currentRefreshCookie = refreshCookieFrom(loginAgain.res);
  });

  await t.test('upload accepts allowed file, rejects bad type and anonymous', async () => {
    const bytes = new TextEncoder().encode('fake-png-content');
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'image/png' }), 'hello.png');

    const anonymous = await fetch(`${baseUrl}/api/v1/uploads`, { method: 'POST', body: form });
    assert.equal(anonymous.status, 401);

    const badTypeForm = new FormData();
    badTypeForm.append('file', new Blob(['plain'], { type: 'text/plain' }), 'note.txt');
    const badType = await api<ErrorBody>('/api/v1/uploads', {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}` },
      body: badTypeForm,
    });
    assert.equal(badType.res.status, 415);
    assert.equal(badType.body.error.code, 'UNSUPPORTED_MEDIA_TYPE');

    const uploaded = await api<{ data: UploadBody }>('/api/v1/uploads', {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}` },
      body: form,
    });
    assert.equal(uploaded.res.status, 201);
    assert.equal(uploaded.body.data.mimetype, 'image/png');
    assert.equal(uploaded.body.data.originalName, 'hello.png');
    assert.match(uploaded.body.data.filename, /^[0-9a-f-]{36}\.png$/);

    const anonymousDownload = await fetch(
      `${baseUrl}/api/v1/uploads/${uploaded.body.data.filename}`,
    );
    assert.equal(anonymousDownload.status, 401);

    const download = await fetch(`${baseUrl}/api/v1/uploads/${uploaded.body.data.filename}`, {
      headers: { authorization: `Bearer ${accessToken}` },
    });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from(bytes));
  });

  await t.test(
    'user.registered is relayed, consumed once, and creates welcome notification',
    async () => {
      let notifications: NotificationBody[] = [];
      const startedAt = Date.now();
      while (Date.now() - startedAt < 15_000) {
        const { res, body } = await api<{
          data: NotificationBody[];
          meta: { count: number };
        }>('/api/v1/notifications', {
          headers: { authorization: `Bearer ${accessToken}` },
        });
        assert.equal(res.status, 200);
        notifications = body.data;
        if (notifications.length > 0) {
          break;
        }
        await sleep(150);
      }

      assert.equal(notifications.length, 1);
      assert.equal(notifications[0]?.type, 'welcome');
      assert.equal(notifications[0]?.title, 'Selamat datang');
      assert.match(notifications[0]?.body ?? '', /Budi/);

      const db = new Client({ connectionString: testDbUrl });
      await db.connect();
      try {
        const outbox = await db.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM outbox_events',
        );
        const inbox = await db.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM inbox_events WHERE consumer = $1',
          [NOTIFICATION_CONSUMER],
        );
        const inboxEvents = await db.query<{ event_id: string }>(
          'SELECT event_id FROM inbox_events WHERE consumer = $1',
          [NOTIFICATION_CONSUMER],
        );
        const notificationsDb = await db.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM notifications WHERE user_id = $1::uuid',
          [userId],
        );
        assert.equal(outbox.rows[0]?.count, '0');
        assert.equal(inbox.rows[0]?.count, '1');
        assert.equal(notificationsDb.rows[0]?.count, '1');
        assert.ok(inboxEvents.rows[0]?.event_id);
      } finally {
        await db.end();
      }
    },
  );

  await t.test('logout revokes session and clears cookie', async () => {
    const loggedOut = await api<undefined>('/api/v1/auth/logout', {
      method: 'POST',
      headers: { cookie: currentRefreshCookie },
    });
    assert.equal(loggedOut.res.status, 204);

    const refreshAfterLogout = await api<ErrorBody>('/api/v1/auth/refresh', {
      method: 'POST',
      headers: { cookie: currentRefreshCookie },
    });
    assert.equal(refreshAfterLogout.res.status, 401);
    assert.equal(refreshAfterLogout.body.error.code, 'INVALID_REFRESH_TOKEN');
  });

  await t.test('swagger json + ui are served', async () => {
    const spec = await api<{ info: { title: string }; paths: Record<string, unknown> }>(
      '/docs/json',
    );
    assert.equal(spec.res.status, 200);
    assert.equal(spec.body.info.title, 'express-ts API');
    assert.ok('/api/v1/auth/register' in spec.body.paths);
    assert.ok('/api/v1/notifications' in spec.body.paths);

    const ui = await fetch(`${baseUrl}/docs/`);
    assert.equal(ui.status, 200);
    assert.match(ui.headers.get('content-type') ?? '', /text\/html/);
  });

  await t.test('unknown route uses error envelope', async () => {
    const missing = await api<ErrorBody>('/does-not-exist');
    assert.equal(missing.res.status, 404);
    assert.equal(missing.body.error.code, 'ROUTE_NOT_FOUND');
    assert.ok(missing.body.requestId.length > 0);
  });
});
