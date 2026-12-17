# express-ts

Starter backend Express + TypeScript dengan event-driven architecture: transactional outbox di PostgreSQL, RabbitMQ topic exchange, consumer terpisah dengan inbox dedupe, retry queue, dan DLQ.

## Stack

- Node 26, npm, TypeScript 5.9, Express 5
- Prisma 7 (`@prisma/adapter-pg`) + PostgreSQL 17
- Redis 8 (refresh session) + RabbitMQ 4 management
- Zod 4 + `@asteasolutions/zod-to-openapi` + Swagger UI
- `amqp-connection-manager`, `redis`, `pino` + `pino-http`
- `jsonwebtoken`, `bcrypt`, `multer`, `http-errors`, `helmet`, `cors`, `cookie-parser`, `dotenv`
- ESLint 10 + Prettier; test pakai `node:test` + `fetch`

## Setup lokal

```bash
nvm use            # Node 26
npm install
cp .env.example .env
podman compose up -d
npm run db:generate
npm run db:migrate
npm run dev        # API di http://localhost:4000
npm run dev:worker # terminal lain: outbox relay + consumer
```

Postgres Compose dipublikasikan di host port `5433` (port `5432` sering sudah dipakai project lain). Ubah `ports` di `compose.yaml` dan `DATABASE_URL` jika ingin memakai `5432`.

Dokumentasi Swagger: `http://localhost:4000/docs` (spec JSON: `/docs/json`).

## Scripts

| Script                                                             | Fungsi                                          |
| ------------------------------------------------------------------ | ----------------------------------------------- |
| `npm run dev`                                                      | API dengan watch mode                           |
| `npm run dev:worker`                                               | Worker (relay + consumer) dengan watch mode     |
| `npm run build` / `npm start` / `npm run start:worker`             | Build dan jalankan hasil build                  |
| `npm run typecheck`                                                | `tsc --noEmit`                                  |
| `npm run lint` / `npm run format` / `npm run format:check`         | ESLint / Prettier                               |
| `npm run db:generate` / `npm run db:migrate` / `npm run db:deploy` | Prisma generate / migrate dev / migrate deploy  |
| `npm run test:integration`                                         | Integration test dengan infra yang sedang jalan |

## Arsitektur event

```
POST /auth/register
  └─ transaksi Prisma: INSERT users + INSERT outbox_events (user.registered)
                                     │
worker.ts                            ▼
  ├─ outbox relay: poll 1s, klaim baris dengan FOR UPDATE SKIP LOCKED,
  │  publish ke exchange `<prefix>.events` (topic) + confirm, lalu hapus baris
  └─ consumer `<prefix>.notification.user-registered`
       └─ transaksi Prisma: INSERT inbox_events (unique event_id + consumer)
          + INSERT notifications
```

- Envelope event: `{ id, type, version, occurredAt, payload, correlationId? }`.
- Publish gagal: baris outbox dipertahankan, `attempts` naik, `nextAttemptAt` di-backoff (maks 60 detik), retry tanpa batas.
- Consumer gagal: event masuk retry queue dengan TTL `5s → 30s → 2m → 10m → 30m` (header `x-retry-count`); setelah 5 retry masuk DLQ `<prefix>.events.dlq`.
- Duplikat event aman: `inbox_events` unique `(event_id, consumer)`; jika insert duplikat, event di-ack tanpa membuat notifikasi lagi.
- Semua nama exchange/queue memakai prefix `RABBITMQ_PREFIX` agar test bisa terisolasi.
- RabbitMQ management UI: `http://localhost:15672` (user/password dari `RABBITMQ_USER`/`RABBITMQ_PASSWORD`, default `guest`/`guest`).

## Auth

- Register tidak auto-login; email dinormalisasi lowercase, password di-hash bcrypt (default cost 12).
- Login: access JWT `15m` di body (`Authorization: Bearer`), refresh JWT `7d` di cookie `HttpOnly; SameSite=Lax; Secure(prod); Path=/api/v1/auth`.
- Session refresh disimpan di Redis (`auth:session:<sid>`): user id + hash `jti` aktif. Setiap refresh merotasi `jti`; pemakaian token lama saat session masih hidup menghapus session (`REFRESH_TOKEN_REUSED`).
- Logout menghapus session dan cookie. Access token yang sudah terbit tetap valid sampai expired (durasi pendek).
- Claim `typ` membedakan access dan refresh token.

## API

Semua response sukses: `{ "data": ... }` (list menambah `meta`). Error: `{ "error": { "code", "message", "details?" }, "requestId" }`.

| Method | Path                             | Auth                                                       |
| ------ | -------------------------------- | ---------------------------------------------------------- |
| POST   | `/api/v1/auth/register`          | -                                                          |
| POST   | `/api/v1/auth/login`             | -                                                          |
| POST   | `/api/v1/auth/refresh`           | refresh cookie                                             |
| POST   | `/api/v1/auth/logout`            | refresh cookie                                             |
| GET    | `/api/v1/users/me`               | Bearer                                                     |
| POST   | `/api/v1/uploads`                | Bearer, multipart field `file` (jpg/png/webp/pdf, max 5MB) |
| GET    | `/api/v1/uploads/:filename`      | Bearer                                                     |
| GET    | `/api/v1/notifications?limit=20` | Bearer                                                     |
| GET    | `/health/live`                   | -                                                          |
| GET    | `/health/ready`                  | -                                                          |
| GET    | `/docs`, `/docs/json`            | -                                                          |

`GET /api/v1/notifications` mengembalikan notifikasi milik user, terbaru dulu. `user.registered` membuat notifikasi `welcome` lewat consumer.

## Infra Podman + app Docker

`compose.yaml` hanya infra (Postgres, Redis, RabbitMQ) untuk **Podman**; `compose.app.yaml` berisi `migrate`, `api`, `worker` untuk **Docker Compose**.

```bash
# infra (Podman): Postgres 5433, Redis 6379, RabbitMQ 5672/15672
podman compose up -d

# app (Docker): build image, migrate, api, worker
docker compose -f compose.app.yaml up -d --build
docker compose -f compose.app.yaml ps -a
docker compose -f compose.app.yaml logs --tail 50 worker

# stop
docker compose -f compose.app.yaml down
podman compose down
```

- `compose.yaml`: service `rabbitmq-init` memperbaiki ownership volume RabbitMQ untuk Podman rootless sebelum broker start. `podman compose up -d` menjalankan semua infra.
- `compose.app.yaml`: build image `express-ts:local` dari `Dockerfile`; tidak membuat container Postgres/Redis/RabbitMQ.
- App Docker konek ke infra Podman lewat port host `host.docker.internal` (`5433`/`6379`/`5672`), plus `extra_hosts` untuk Docker Linux. Kalau app jalan di host lain, override `APP_DATABASE_URL`, `APP_REDIS_URL`, `APP_RABBITMQ_URL`.
- Deploy ke server amd64: `docker build --platform linux/amd64 -t express-ts:local .` (atau `podman build ...` bila memakai Podman).
- Image runtime: `node:26-bookworm-slim`, non-root user `node`, Prisma CLI disertakan untuk service `migrate`.

## Integration test

```bash
podman compose up -d
# isi .env dulu (JWT secret, DATABASE_URL, dll.)
npm run test:integration
```

Test membuat database terpisah `express_ts_test` (jika belum ada), menjalankan `prisma migrate deploy`, memakai Redis DB `1`, dan prefix RabbitMQ acak. Proses API dan worker di-spawn sungguhan. Alur yang diuji: health, register/validasi/duplikat, login, refresh rotation + reuse detection, upload/download, event `user.registered` → notifikasi + cek tabel outbox/inbox, logout, Swagger, route 404.

## Panduan validasi & collection Bruno

- [`VALIDATION.md`](./VALIDATION.md): langkah validasi end-to-end (infra Podman + app Docker), curl, DB, RabbitMQ (retry/DLQ), integration test, dan troubleshooting.
- [`bruno/`](./bruno/): collection Bruno (format `.bru` v2) berisi folder Health, Auth, Users, Uploads, Notifications, Docs beserta assertions. Buka folder `bruno/` di Bruno app dan pilih environment `Local`, atau jalankan via CLI:

```bash
cd bruno
npx -y @usebruno/cli@4.4.0 run --env Local
```

Gunakan `baseUrl: http://localhost:4000` (bukan `127.0.0.1`) agar cookie refresh `Secure` terkirim.

## Catatan / batasan starter

- Belum ada rate limiting, S3/MinIO, OpenTelemetry, seed, pagination cursor, atau push registry/multi-arch.
- CSP dimatikan hanya untuk route `/docs` agar Swagger UI bisa memuat script inline; route API tetap memakai CSP default Helmet.
- File upload disimpan di disk lokal (`UPLOAD_DIR`, volume `uploads` saat container).
- `inbox_events` dan `notifications` belum punya job pembersihan data lama.
