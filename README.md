# Candidate Application Pipeline

A small NestJS service that ingests candidate applications, persists them in PostgreSQL via Prisma, stores resumes through an S3-compatible storage abstraction (mock/local by default), and processes each submission asynchronously through a BullMQ queue.

## Pipeline

```
Submit (HTTP)
    -> Validate DTO + file
    -> Store resume (StorageService)
    -> Persist Candidate row (status = PENDING)
    -> Enqueue 'process-application' job (BullMQ / Redis)
    -> Worker reads file, updates status PROCESSING -> PROCESSED, sends notification
```

On failure the worker retries with exponential backoff (3 attempts) and ultimately marks the candidate `FAILED`.

## Prerequisites

| Tool | Version | Why | Install |
| --- | --- | --- | --- |
| Node.js | 20+ | Runtime | https://nodejs.org or `nvm install 20` |
| npm | 10+ | Package manager (ships with Node) | n/a |
| Docker Desktop | latest | Runs Postgres + Redis locally | https://www.docker.com/products/docker-desktop |
| `curl` | any | Hit the API in tests | preinstalled on macOS / Linux |

Verify everything is in place:

```bash
node --version            # v20.x or newer
docker --version          # Docker version 24+ ...
docker compose version    # Docker Compose version v2+
docker info >/dev/null && echo 'docker daemon is running'
```

If `docker info` errors, **start Docker Desktop first** before continuing.

---

## Testing

Two layers, in increasing order of effort and realism.

### Layer 1 — Automated tests (no Docker, ~2 seconds)

These mock Postgres, Redis, and the filesystem, so they run anywhere with just Node + `npm install`.

```bash
npm install         # one-time
npm test            # 8 unit tests (CandidatesService + CandidateProcessor + AppController)
npm run test:e2e    # 5 e2e tests (real Nest HTTP layer, mocked DB / queue / storage)
npm run test:cov    # same as `npm test` plus a coverage report under ./coverage
npm run lint        # eslint with --fix
```

Expected output (unit):

```
Test Suites: 3 passed, 3 total
Tests:       8 passed, 8 total
```

Expected output (e2e):

```
Test Suites: 2 passed, 2 total
Tests:       5 passed, 5 total
```

### Layer 2 — Full end-to-end against real Postgres + Redis

This exercises every component: HTTP -> Prisma/Postgres -> file on disk -> BullMQ/Redis -> worker -> status transitions -> mock notification.

#### Step 1. Start the infrastructure

```bash
docker compose up -d
```

This pulls and starts two containers (the first run takes ~30 seconds; later runs are instant):

| Container | Image | Host port | Container port |
| --- | --- | --- | --- |
| `candidate-pipeline-postgres` | `postgres:16-alpine` | **5433** | 5432 |
| `candidate-pipeline-redis` | `redis:7-alpine` | 6379 | 6379 |

> Postgres is mapped to host port **5433** (not 5432) so it doesn't conflict with a system Postgres / Postgres.app installation. If 5432 is free on your machine, you can switch the mapping back to `5432:5432` in `docker-compose.yml` and update `DATABASE_URL` to match.

Verify both containers are up and healthy:

```bash
docker compose ps
```

You should see `STATUS` showing `Up ... (healthy)` for both. If Postgres shows `(health: starting)`, give it a few more seconds.

#### Step 2. Configure environment

```bash
cp .env.example .env
```

This copies in all the env vars the app needs (port, DB URL, Redis host/port, upload dir, max upload size) — defaults match the docker-compose service. No edits required.

#### Step 3. Install dependencies (first time only)

```bash
npm install
```

#### Step 4. Run the database migration

```bash
npx prisma migrate dev --name init
```

This:

1. Connects to Postgres on `localhost:5433`
2. Creates a `Candidate` table and `CandidateStatus` enum
3. Records the migration in `prisma/migrations/`
4. Regenerates the Prisma client

Expected: `Your database is now in sync with your schema.`

#### Step 5. Start the API

```bash
npm run start:dev
```

Watch for these log lines (in order):

```
[Nest] LOG [InstanceLoader] PrismaModule dependencies initialized
[Nest] LOG [PrismaService] Prisma connected
[Nest] LOG [NestApplication] Nest application successfully started
[Nest] LOG [Bootstrap] Listening on http://localhost:3000/api
```

Leave this terminal open — every pipeline step will log here.

#### Step 6. Submit a candidate

In **another terminal** (keep the API one running):

```bash
echo "%PDF-1.4 fake resume contents" > /tmp/resume.pdf

curl -i -X POST http://localhost:3000/api/candidates \
  -F fullName='Ada Lovelace' \
  -F email=ada@example.com \
  -F position='Software Engineer' \
  -F yearsOfExperience=5 \
  -F resume=@/tmp/resume.pdf
```

Expected `201 Created` body:

```json
{
  "id": "<uuid>",
  "fullName": "Ada Lovelace",
  "email": "ada@example.com",
  "phone": null,
  "position": "Software Engineer",
  "yearsOfExperience": 5,
  "status": "PENDING",
  "resume": { "key": "resumes/<uuid>.pdf", "mimeType": "application/pdf", "size": 30 },
  "processingNotes": null,
  "createdAt": "...",
  "updatedAt": "...",
  "jobId": "<uuid>"
}
```

#### Step 7. Watch the pipeline run

In the API terminal, within ~1 second of the submit, you should see:

```
[CandidatesService] Submitted candidate id=<uuid> email=ada@example.com jobId=<uuid>
[CandidateProcessor] Processing candidate <uuid> (attempt 1)
[CandidateProcessor] Processed candidate <uuid>
[NotificationsService] {"type":"email","template":"application-received","to":"ada@example.com",...}
```

#### Step 8. Verify each layer of the pipeline

**Status transitioned to `PROCESSED`:**

```bash
curl http://localhost:3000/api/candidates/<uuid-from-step-6>
```

Look for `"status": "PROCESSED"` and a populated `processingNotes` like `Parsed resume: bytes=30, ext=pdf, mime=application/pdf`.

**File landed in mock S3:**

```bash
ls -la uploads/resumes/
```

You'll see `<uuid>.pdf` plus a sibling `<uuid>.pdf.meta.json` (the mock storage's content-type sidecar).

**Row exists in Postgres:**

```bash
docker compose exec postgres psql -U candidate -d candidate_pipeline \
  -c 'select id, email, status, "processingNotes" from "Candidate";'
```

**Job was tracked by BullMQ in Redis:**

```bash
docker compose exec redis redis-cli KEYS 'bull:candidate-applications:*'
```

You'll see keys like `:meta`, `:completed`, `:id`, etc.

**List all candidates:**

```bash
curl http://localhost:3000/api/candidates | jq
```

#### Step 9. Try the failure paths

These should all be rejected cleanly — useful for proving validation works.

| Scenario | Command | Expected |
| --- | --- | --- |
| Duplicate email | re-run the same `curl` from step 6 | `409 Conflict`, body says "A candidate with this email already exists" |
| Invalid email | `curl -i -X POST .../api/candidates -F fullName=Eve -F email=not-an-email -F position=Eng -F resume=@/tmp/resume.pdf` | `400 Bad Request` listing validation errors |
| Wrong file type | `echo hi > /tmp/note.txt && curl -i -X POST .../api/candidates -F fullName=Bob -F email=bob@example.com -F position=Eng -F resume=@/tmp/note.txt` | `400 Bad Request` ("Validation failed (current file type is text/plain, expected ...)") |
| Missing required field | omit `fullName` from the form | `400 Bad Request` listing the missing field |
| Worker failure -> `FAILED` | submit, then `rm uploads/resumes/<uuid>.pdf` before the worker reads it | After ~6 seconds (3 retries with backoff), `GET /api/candidates/<uuid>` shows `"status": "FAILED"` |

#### Step 10. Tear down

```bash
docker compose down       # stop containers, keep data volumes
docker compose down -v    # also wipe Postgres + Redis data
rm -rf uploads/           # clear the mock S3 bucket
```

---

## API reference

### `POST /api/candidates`

Submit a new candidate application as `multipart/form-data`.

| Field               | Type   | Required | Notes                                                 |
| ------------------- | ------ | -------- | ----------------------------------------------------- |
| `fullName`          | string | yes      | 1-200 chars                                           |
| `email`             | string | yes      | Unique                                                |
| `phone`             | string | no       | Loose phone validation                                |
| `position`          | string | yes      |                                                       |
| `yearsOfExperience` | number | no       | Integer 0-80                                          |
| `resume`            | file   | yes      | `pdf`, `doc`, or `docx`; max 5 MB (configurable)      |

Returns `201` with the persisted candidate and the BullMQ `jobId`. Errors: `400` for validation/file errors, `409` for duplicate emails.

### `GET /api/candidates/:id`

Fetch a single candidate row. Use this to poll the `status` field as the worker advances `PENDING -> PROCESSING -> PROCESSED`.

### `GET /api/candidates`

List the most recent 100 candidates.

---

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md) for diagrams, data flow, and design rationale.

| Concern        | Module                                                          |
| -------------- | --------------------------------------------------------------- |
| HTTP API       | [src/candidates/candidates.controller.ts](src/candidates/candidates.controller.ts) |
| Orchestration  | [src/candidates/candidates.service.ts](src/candidates/candidates.service.ts) |
| Background job | [src/candidates/candidate.processor.ts](src/candidates/candidate.processor.ts) (`@Processor`) |
| Queue setup    | [src/queue/queue.module.ts](src/queue/queue.module.ts) (BullMQ, Redis-backed) |
| Database       | [src/prisma/prisma.service.ts](src/prisma/prisma.service.ts) + [prisma/schema.prisma](prisma/schema.prisma) |
| File storage   | [src/storage/storage.service.ts](src/storage/storage.service.ts) (interface) + [src/storage/local-storage.service.ts](src/storage/local-storage.service.ts) (mock S3 on disk) |
| Notifications  | [src/notifications/notifications.service.ts](src/notifications/notifications.service.ts) (mock email) |

The `StorageService` interface is shaped after S3 (`putObject` / `getObject` / `deleteObject` / `getSignedUrl`). To swap the local-disk mock for real S3 or MinIO, only `LocalStorageService` needs to be replaced and rebound in `StorageModule`.

---

## Configuration

All settings come from `.env` and are surfaced through `ConfigService` under namespaces defined in [src/config/configuration.ts](src/config/configuration.ts):

| Env var            | Default                                                                            | Purpose                       |
| ------------------ | ---------------------------------------------------------------------------------- | ----------------------------- |
| `PORT`             | `3000`                                                                             | HTTP port                     |
| `DATABASE_URL`     | `postgresql://candidate:candidate@localhost:5433/candidate_pipeline?schema=public` | Prisma datasource             |
| `REDIS_HOST`       | `localhost`                                                                        | BullMQ Redis host             |
| `REDIS_PORT`       | `6379`                                                                             | BullMQ Redis port             |
| `UPLOAD_DIR`       | `./uploads`                                                                        | Mock S3 storage root          |
| `MAX_UPLOAD_BYTES` | `5242880`                                                                          | Max resume size (5 MB)        |

---

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `P1000: Authentication failed` from `prisma migrate` | A different Postgres (e.g. Postgres.app, Homebrew) is on port `5432` and intercepting the connection | The compose file already maps Postgres to **5433** to avoid this; make sure your `.env` has `localhost:5433` in `DATABASE_URL` |
| `ECONNREFUSED 127.0.0.1:5433` | Docker isn't running, or `docker compose up -d` hasn't been run yet | `docker info` to confirm daemon, then `docker compose up -d` |
| `ECONNREFUSED 127.0.0.1:6379` | Redis container isn't up | `docker compose up -d`; check `docker compose ps` for health |
| API returns `400` for any submission | File-validation pipe rejected the upload | Check `Content-Type` is `application/pdf`, `application/msword`, or the docx variant; check size <= 5 MB |
| Worker logs `Job ... failed: ENOENT` and row stays `PROCESSING` | Resume file was deleted from `./uploads` after submit | This is the deliberate failure-path test from step 9; after 3 attempts the row flips to `FAILED` |
| `Port 3000 is already in use` | Something else is on 3000 | Set `PORT=3001` (or anything free) in `.env` and restart `npm run start:dev` |

---

## Project layout

```
prisma/
  schema.prisma          Candidate model + CandidateStatus enum
  migrations/            Generated by `prisma migrate dev`
src/
  app.module.ts          Root module (Config, Prisma, Storage, Notifications, Candidates)
  main.ts                Bootstrap (global 'api' prefix, ValidationPipe)
  candidates/            Controller, service, BullMQ @Processor, DTOs
  config/                Config loader
  notifications/         Mock email/notification service
  prisma/                PrismaService + global module
  queue/                 BullMQ module + queue/job constants
  storage/               StorageService interface + LocalStorageService (mock S3)
test/
  app.e2e-spec.ts
  candidates.e2e-spec.ts API smoke test with mocked DB/queue/storage
docker-compose.yml       Postgres 16 + Redis 7
.env.example             Sample environment variables
ARCHITECTURE.md          System design, diagrams, trade-offs
```
