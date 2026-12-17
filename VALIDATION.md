# Validasi End-to-End

Panduan step-by-step menjalankan dan memvalidasi API `express-ts` (auth, upload, notifikasi lewat transactional outbox + RabbitMQ consumer, Swagger, integration test, dan collection Bruno).

Semua perintah dijalankan dari root project (`/Users/donidarmawan/test/express-ts`).

## 0. Prasyarat

```bash
export PATH="/Users/donidarmawan/.nvm/versions/node/v26.14.0/bin:$PATH"
node -v   # harus v26.x
podman --version
podman compose version
docker --version
docker compose version
```

Infra (Postgres, Redis, RabbitMQ) jalan di **Podman** lewat `compose.yaml`; app (`migrate`, `api`, `worker`) jalan di **Docker** lewat `compose.app.yaml`.

Pastikan `.env` ada (salin dari `.env.example` jika belum):

```bash
cp .env.example .env
```

Port host yang dipakai:

| Service  | Port host                                   |
| -------- | ------------------------------------------- |
| API      | `4000`                                      |
| Postgres | `5433` (`5432` sering dipakai project lain) |
| Redis    | `6379`                                      |
| RabbitMQ | `5672`, UI `15672` (`guest`/`guest`)        |

## 1. Jalankan stack

### Opsi A — infra Podman + app Docker (menjalankan image final)

```bash
# infra: Postgres 5433, Redis 6379, RabbitMQ 5672/15672
podman compose up -d
podman ps -a --format '{{.Names}} {{.Status}}' | grep express-ts

# app: build image, migrate, api, worker
docker compose -f compose.app.yaml up -d --build
docker compose -f compose.app.yaml ps -a
```

Harapan:

- Infra Podman: `express-ts_postgres_1`, `express-ts_redis_1`, `express-ts_rabbitmq_1` -> `Up ... (healthy)`; `express-ts_rabbitmq-init_1` -> `Exited (0)`.
- App Docker: `migrate` -> `Exited (0)`; `api`, `worker` -> `Up`.

Cek log app:

```bash
docker compose -f compose.app.yaml logs --tail 20 api
docker compose -f compose.app.yaml logs --tail 20 worker
```

Log worker harus memuat `worker ready` dan queue `dev.notification.user-registered`.

`compose.app.yaml` default konek ke infra lewat `host.docker.internal` (port host `5433`/`6379`/`5672`). Kalau app Docker jalan di host lain, override `APP_DATABASE_URL`, `APP_REDIS_URL`, `APP_RABBITMQ_URL` di environment/.env.

### Opsi B — dev lokal (infra Podman + watch mode)

```bash
podman compose up -d
npm install
npm run db:generate
npm run db:migrate
# terminal 1
npm run dev
# terminal 2
npm run dev:worker
```

API di `http://localhost:4000`, worker menangani outbox relay + consumer RabbitMQ.

## 2. Health & dokumentasi

```bash
curl -i http://localhost:4000/health/live
curl -s http://localhost:4000/health/ready
```

Harapan `GET /health/live` -> `200`:

```json
{ "data": { "status": "ok" } }
```

Harapan `GET /health/ready` -> `200`:

```json
{
  "data": {
    "status": "ready",
    "checks": { "database": "ok", "redis": "ok", "rabbitmq": "ok" }
  }
}
```

Jika dependency belum siap -> `503` dengan `error.code = NOT_READY` dan `error.details.checks`.

Header `x-request-id` boleh dikirim dan akan di-echo:

```bash
curl -s -D - -o /dev/null http://localhost:4000/health/live -H 'x-request-id: validasi-1' | grep -i x-request-id
```

Swagger:

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:4000/docs/
curl -s http://localhost:4000/docs/json | head -c 300
```

Harapan: `/docs/` -> `200` HTML, `/docs/json` -> spec OpenAPI 3.1 berisi path `/api/v1/auth/register`, `/api/v1/notifications`, dll.

## 3. Auth via curl

Gunakan `http://localhost:4000`, **bukan** `127.0.0.1`, karena container berjalan dengan `NODE_ENV=production` sehingga cookie `refreshToken` bertanda `Secure`. Curl dan Bruno mengirim cookie `Secure` ke `localhost`, tidak ke `127.0.0.1`.

```bash
export BASE=http://localhost:4000
export EMAIL="valid-$(date +%s)@example.com"
export PASS=password123
TMP=$(mktemp -d)
```

### 3.1 Register

```bash
curl -s -X POST "$BASE/api/v1/auth/register" \
  -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"name\":\"Budi\"}"
```

Harapan `201`: `{ "data": { "id", "email": "...", "name": "Budi", "createdAt" } }` tanpa `passwordHash`.

Validasi input salah -> `422`, `error.code = VALIDATION_ERROR`, ada `error.details`:

```bash
curl -s -X POST "$BASE/api/v1/auth/register" \
  -H 'content-type: application/json' \
  -d '{"email":"not-an-email","password":"short"}'
```

Email duplikat -> `409`, `error.code = EMAIL_TAKEN`:

```bash
curl -s -X POST "$BASE/api/v1/auth/register" \
  -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}"
```

### 3.2 Login

```bash
curl -s -D "$TMP/login.headers" -c "$TMP/login.cookies" -o "$TMP/login.json" \
  -X POST "$BASE/api/v1/auth/login" \
  -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}"

export TOKEN=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1])).data.accessToken)" "$TMP/login.json")
```

Harapan `200`: `data.accessToken`, `data.tokenType = "Bearer"`, `data.expiresIn`, `data.user`. Cek cookie:

```bash
grep -i '^set-cookie' "$TMP/login.headers"
```

Harapan: `refreshToken=...; Path=/api/v1/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`.

Password salah -> `401`, `error.code = INVALID_CREDENTIALS`.

### 3.3 Protected route `/users/me`

```bash
curl -s -o /dev/null -w '%{http_code}\n' "$BASE/api/v1/users/me" -H "authorization: Bearer $TOKEN"
curl -s "$BASE/api/v1/users/me" -H "authorization: Bearer $TOKEN"
curl -s "$BASE/api/v1/users/me"
```

Harapan: `200` dengan `data.email = $EMAIL`; tanpa token -> `401`, `error.code = UNAUTHORIZED`.

### 3.4 Refresh rotation + reuse detection

```bash
# refresh pertama: cookie lama ditukar, cookie baru disimpan
curl -s -b "$TMP/login.cookies" -c "$TMP/rotated.cookies" \
  -X POST "$BASE/api/v1/auth/refresh" -w '\n%{http_code}\n'

# pakai cookie lama lagi -> reuse terdeteksi, session dicabut
curl -s -b "$TMP/login.cookies" -X POST "$BASE/api/v1/auth/refresh" -w '\n%{http_code}\n'

# cookie hasil rotasi juga sudah tidak valid
curl -s -b "$TMP/rotated.cookies" -X POST "$BASE/api/v1/auth/refresh" -w '\n%{http_code}\n'
```

Harapan:

1. Refresh pertama -> `200`, body berisi `data.accessToken` baru, `Set-Cookie` baru berbeda dari sebelumnya.
2. Refresh dengan cookie lama -> `401`, `error.code = REFRESH_TOKEN_REUSED`.
3. Refresh dengan cookie hasil rotasi setelah reuse -> `401`, `error.code = INVALID_REFRESH_TOKEN`.

### 3.5 Logout

```bash
curl -s -c "$TMP/login2.cookies" -X POST "$BASE/api/v1/auth/login" \
  -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" > /dev/null

curl -s -b "$TMP/login2.cookies" -c "$TMP/logout.cookies" \
  -X POST "$BASE/api/v1/auth/logout" -w '%{http_code}\n'

curl -s -b "$TMP/logout.cookies" -X POST "$BASE/api/v1/auth/refresh" -w '\n%{http_code}\n'
```

Harapan: logout -> `204`; refresh setelah logout -> `401`, `error.code = MISSING_REFRESH_TOKEN` (cookie sudah dibersihkan). Access token yang sudah terbit tetap valid sampai expired (stateless JWT).

## 4. Upload & download

Login ulang untuk mendapat access token yang valid (cookie tidak dibutuhkan untuk upload):

```bash
curl -s -c "$TMP/login.cookies" -X POST "$BASE/api/v1/auth/login" \
  -H 'content-type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" > "$TMP/login.json"
export TOKEN=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1])).data.accessToken)" "$TMP/login.json")
```

Upload valid (`201`):

```bash
curl -s -X POST "$BASE/api/v1/uploads" \
  -H "authorization: Bearer $TOKEN" \
  -F 'file=@bruno/fixtures/sample.png;type=image/png'
```

Harapan: `data.filename` berformat UUID + `.png`, `originalName = "sample.png"`, `mimetype = "image/png"`.

Download file hasil upload (`200`):

```bash
export FILENAME=$(curl -s -X POST "$BASE/api/v1/uploads" \
  -H "authorization: Bearer $TOKEN" \
  -F 'file=@bruno/fixtures/sample.png;type=image/png' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).data.filename))")

curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
  "$BASE/api/v1/uploads/$FILENAME" \
  -H "authorization: Bearer $TOKEN"
```

Harapan: `200 image/png` (atau `image/png` dengan charset), tanpa token -> `401 UNAUTHORIZED`.

Tipe tidak diizinkan -> `415`, `error.code = UNSUPPORTED_MEDIA_TYPE`:

```bash
curl -s -X POST "$BASE/api/v1/uploads" \
  -H "authorization: Bearer $TOKEN" \
  -F 'file=@bruno/fixtures/note.txt;type=text/plain' -w '\n%{http_code}\n'
```

File > 5MB -> `413`, `error.code = FILE_TOO_LARGE`:

```bash
curl -s -X POST "$BASE/api/v1/uploads" \
  -H "authorization: Bearer $TOKEN" \
  -F 'file=@bruno/fixtures/large.png;type=image/png' -w '\n%{http_code}\n'
```

Cek isi `uploads/` (dev) atau volume container app Docker:

```bash
docker compose -f compose.app.yaml exec api ls -l /app/uploads
```

## 5. Notifikasi, outbox, inbox

Register di langkah 3 memasukkan baris `users` + `outbox_events` dalam satu transaksi. Worker melakukan relay ke exchange `dev.events` (routing key `user.registered`), lalu consumer `dev.notification.user-registered` menulis `inbox_events` + `notifications` (`welcome`).

Tunggu ±1–3 detik (polling relay default 1000ms), lalu:

```bash
curl -s "$BASE/api/v1/notifications" -H "authorization: Bearer $TOKEN"
```

Harapan `200`: `data` berisi minimal 1 notifikasi `type = "welcome"`, `title = "Selamat datang"`, `body` menyebut `"Budi"`, `meta.count` = jumlah item.

Validasi query: `limit=101` -> `422 VALIDATION_ERROR`; tanpa token -> `401 UNAUTHORIZED`.

```bash
curl -s "$BASE/api/v1/notifications?limit=101" -H "authorization: Bearer $TOKEN" -w '\n%{http_code}\n'
curl -s "$BASE/api/v1/notifications" -w '\n%{http_code}\n'
```

Cek DB (outbox harus kosong setelah relay, inbox 1, notifications 1 untuk user ini):

```bash
podman exec express-ts_postgres_1 psql -U postgres -d express_ts -c \
  "SELECT (SELECT count(*) FROM outbox_events) AS outbox,
          (SELECT count(*) FROM inbox_events WHERE consumer = 'notification.user-registered') AS inbox,
          (SELECT count(*) FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = '$EMAIL') AS notif;"
```

Harapan: `outbox = 0`, `inbox = 1`, `notif = 1`.

Jika notifikasi belum muncul: pastikan service `worker` Up (`docker compose -f compose.app.yaml ps -a`), cek `docker compose -f compose.app.yaml logs --tail 50 worker`, dan pastikan RabbitMQ Podman healthy.

## 6. Topology RabbitMQ, retry queue, DLQ

Cek exchange, queue, dan argumen retry:

```bash
podman exec express-ts_rabbitmq_1 rabbitmqctl list_exchanges name type | grep dev
podman exec express-ts_rabbitmq_1 rabbitmqctl list_queues name messages arguments | grep dev
```

Harapan:

- Exchange topic: `dev.events`, `dev.events.dlx`
- Queue: `dev.events.dlq`, `dev.notification.user-registered`, `dev.retry.user.registered.1` .. `.5`
- Retry queue punya `x-message-ttl` bertingkat `[5000, 30000, 120000, 600000, 1800000]` ms dan dead-letter balik ke `dev.events` dengan routing key `user.registered`.
- Queue consumer dead-letter ke `dev.events.dlx`/`dev.events.dlq`.

### Uji DLQ manual (payload bukan JSON)

Publish pesan rusak ke exchange `dev.events`:

```bash
curl -s -u guest:guest -X POST http://localhost:15672/api/exchanges/%2F/dev.events/publish \
  -H 'content-type: application/json' \
  -d '{"properties":{},"routing_key":"user.registered","payload":"not-json","payload_encoding":"string"}'
```

Harapan: response `{"routed":true}`. Consumer menolak pesan (`nack` tanpa requeue) dan pesan masuk `dev.events.dlq`.

Cek:

```bash
curl -s -u guest:guest http://localhost:15672/api/queues/%2F/dev.events.dlq | \
  node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log('dlq messages:', JSON.parse(s).messages))"
docker compose -f compose.app.yaml logs --tail 20 worker | grep -i malformed
```

Harapan: `dlq messages: 1`, log worker memuat `Discarding malformed event message`.

Purge DLQ setelah uji:

```bash
curl -s -u guest:guest -X DELETE http://localhost:15672/api/queues/%2F/dev.events.dlq/contents
```

### Retry (opsional)

Event valid dengan `payload.userId` yang tidak ada di tabel `users` akan gagal saat insert `notifications` (FK violation). Pesan dijadwalkan ke `dev.retry.user.registered.1` dengan `x-retry-count: 1`, TTL 5 detik, lalu dikembalikan ke queue consumer. Setelah 5 kegagalan (`MAX_RETRIES=5`) pesan masuk DLQ.

## 7. Integration test

Dengan infra (`postgres`, `redis`, `rabbitmq`) berjalan:

```bash
npm run test:integration
```

Test membuat database terpisah `express_ts_test`, menjalankan `prisma migrate deploy`, memakai Redis DB `1` dan prefix RabbitMQ acak, lalu spawn API + worker sungguhan. Harapan: semua subtest lulus (`pass 11`), termasuk health, register/validasi/duplikat, login, refresh rotation + reuse, upload/download, alur `user.registered` -> notifikasi, outbox/inbox DB, logout, Swagger, 404.

## 8. Collection Bruno

Collection ada di `bruno/` (format `.bru` v2). Isi:

- `bruno.json` + `collection.bru`
- `environments/Local.bru` (`baseUrl = http://localhost:4000`)
- `1-Health`, `2-Auth`, `3-Users`, `4-Uploads`, `5-Notifications`, `6-Docs`
- `fixtures/sample.png`, `fixtures/note.txt`, `fixtures/large.png` (>5MB)

Alur Auth berurutan: register email unik (dibuat pre-request script) -> validasi 422 -> duplikat 409 -> login salah 401 -> login 200 (simpan `accessToken` + cookie refresh) -> refresh rotation -> reuse cookie lama (`REFRESH_TOKEN_REUSED`) -> login ulang -> logout -> refresh setelah logout. Setiap request punya `tests` assertion.

### Jalankan di Bruno app

1. Buka Bruno -> **Open Collection** -> pilih folder `bruno/`.
2. Pilih environment **Local** di kanan atas.
3. Jalankan collection/folder, atau request satu per satu (urutan `seq` sudah diatur).
4. Fixture upload di-resolve relatif terhadap root collection (`fixtures/...`).

Jika mengganti host, ubah `baseUrl` di `environments/Local.bru`; gunakan `localhost` (bukan `127.0.0.1`) agar cookie `Secure` terkirim.

### Jalankan via CLI

```bash
export PATH="/Users/donidarmawan/.nvm/versions/node/v26.14.0/bin:$PATH"
cd bruno
npx -y @usebruno/cli@4.4.0 run --env Local
```

Harapan: `24 requests` lulus, `51 tests` lulus. Setiap run mendaftarkan user baru dengan email unik; request notifikasi menunggu 3 detik agar relay + consumer selesai.

## 9. Cleanup

```bash
# hentikan app Docker (volume uploads tetap ada)
docker compose -f compose.app.yaml down

# hentikan infra Podman (volume DB/Redis/RabbitMQ tetap ada)
podman compose down

# hapus volume juga
docker compose -f compose.app.yaml down -v
podman compose down -v
```

Hapus file sementara curl: `rm -rf "$TMP"`.

## 10. Troubleshooting

| Gejala                                                                | Penyebab & solusi                                                                                                                                                                                                                   |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node -v` menunjukkan v16 / perintah `npm` aneh                       | Shell default memakai Node lama. Jalankan `export PATH="/Users/donidarmawan/.nvm/versions/node/v26.14.0/bin:$PATH"` atau `nvm use`.                                                                                                 |
| `docker: command not found`                                           | App stack butuh Docker + Docker Compose; install Docker Desktop/Engine lalu cek `docker --version` dan `docker compose version`.                                                                                                    |
| `docker compose -f compose.app.yaml up` gagal build / image           | Jalankan dari root project (build context `.`), cek `Dockerfile`; build ulang `docker compose -f compose.app.yaml build --no-cache` lalu `up -d`.                                                                                   |
| App Docker tidak bisa konek ke Postgres/Redis/RabbitMQ Podman         | Pastikan infra Podman sudah `podman compose up -d` dan port `5433`/`6379`/`5672` terbuka. Default pakai `host.docker.internal`; untuk infra di host lain override `APP_DATABASE_URL`, `APP_REDIS_URL`, `APP_RABBITMQ_URL`.          |
| Postgres bentrok di port `5432`                                       | Compose mempublikasikan Postgres di host `5433` karena `5432` dipakai project lain. Jika mengganti port, sesuaikan `ports` di `compose.yaml` dan `APP_DATABASE_URL` (atau `DATABASE_URL` dev).                                      |
| RabbitMQ gagal start / permission volume (Podman rootless)            | Service `rabbitmq-init` harus selesai (`Exited (0)`) sebelum `rabbitmq`. Cek `podman logs express-ts_rabbitmq-init_1`, lalu recreate: `podman compose up -d --force-recreate`.                                                      |
| `/health/ready` `503`                                                 | Cek infra (`podman ps`: postgres/redis/rabbitmq healthy), log API (`docker compose -f compose.app.yaml logs --tail 50 api`), dan nilai `JWT_ACCESS_SECRET`/`JWT_REFRESH_SECRET` di `.env` tidak kosong.                             |
| Cookie refresh tidak terkirim di curl/Bruno                           | Pakai `http://localhost:4000` bukan `http://127.0.0.1:4000`; cookie `Secure` hanya dianggap aman untuk `localhost`.                                                                                                                 |
| Login sukses tapi `refresh` mengembalikan `401 MISSING_REFRESH_TOKEN` | Cookie jar tidak dipakai (`curl` tanpa `-b/-c`) atau host berbeda. Cek `Path=/api/v1/auth` cocok dengan URL `/api/v1/auth/refresh`.                                                                                                 |
| Notifikasi `welcome` tidak muncul                                     | Worker tidak jalan atau belum relay. Pastikan service `worker` Up (`docker compose -f compose.app.yaml ps -a`), log memuat `worker ready`, tunggu >1 detik, cek queue `dev.notification.user-registered` dan tabel `outbox_events`. |
| Upload `413 FILE_TOO_LARGE`                                           | Ukuran file > `MAX_UPLOAD_BYTES` (default 5242880 = 5MB). Naikkan env bila perlu lalu recreate container.                                                                                                                           |
| Upload `415 UNSUPPORTED_MEDIA_TYPE`                                   | Hanya `image/jpeg`, `image/png`, `image/webp`, `application/pdf`. Pastikan part multipart mengirim content-type yang benar.                                                                                                         |
| Upload `400 FILE_REQUIRED`                                            | Field multipart harus bernama `file`.                                                                                                                                                                                               |
| Bruno menolak file / request ter-skip                                 | File `.bru` harus format v2; mode body multipart di blok method adalah `body: multipartForm` (blok isinya tetap `body:multipart-form`). Path `@file()` relatif terhadap root collection `bruno/`.                                   |
| Port `4000`/`5433`/`6379`/`5672`/`15672` sudah dipakai                | Hentikan service yang bentrok atau ubah mapping port di `compose.yaml`/`compose.app.yaml` + `baseUrl`/`APP_DATABASE_URL`/`APP_REDIS_URL`/`APP_RABBITMQ_URL`.                                                                        |
| `npm run test:integration` gagal koneksi DB/Redis/RabbitMQ            | Infra harus jalan (`podman compose up -d`) dan `.env` valid. Test membuat `express_ts_test` dan memakai Redis DB `1`.                                                                                                               |
| `zodSchema.openapi is not a function` (jika menambah schema baru)     | Import `z`/`ZodError` dari `src/common/zod.ts`, bukan langsung dari `zod`, agar `extendZodWithOpenApi` terpasang.                                                                                                                   |
