# Architecture

This document describes the design of the **Candidate Application Pipeline** service: how a submission flows from HTTP request to a processed database record, the modules involved, and the trade-offs that informed each decision.

## 1. High-level overview

The service is a single NestJS process exposing an HTTP API. Submissions are stored synchronously (so the client gets a stable resource id) and then handed off to a BullMQ-backed background worker for any work that must not block the request — file inspection, notifications, future enrichment.

```mermaid
flowchart LR
    Client[HTTP Client] -->|"POST /api/candidates (multipart)"| API[Nest HTTP Layer]
    API -->|201 Created| Client

    subgraph App [Nest Application Process]
        API --> Service[CandidatesService]
        Service --> Storage[StorageService]
        Service --> Prisma[PrismaService]
        Service -->|enqueue| Queue[BullMQ Queue]
        Queue --> Worker[CandidateProcessor]
        Worker --> Storage
        Worker --> Prisma
        Worker --> Notify[NotificationsService]
    end

    Storage <-->|files| Disk[("Local disk<br/>./uploads (mock S3)")]
    Prisma <-->|SQL| Postgres[("PostgreSQL")]
    Queue <-->|jobs| Redis[("Redis")]
    Notify -->|"log (mock email)"| Stdout[stdout]
```

## 2. Request lifecycle

A successful `POST /api/candidates` traverses the system as follows:

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant Ctrl as CandidatesController
    participant Svc as CandidatesService
    participant Stg as StorageService
    participant DB as PrismaService
    participant Q as BullMQ Queue
    participant W as CandidateProcessor
    participant N as NotificationsService

    C->>Ctrl: POST /api/candidates (multipart)
    Ctrl->>Ctrl: ValidationPipe + ParseFilePipe (mime, size)
    Ctrl->>Svc: submitApplication(dto, file)
    Svc->>Stg: putObject(key, buffer, mime)
    Stg-->>Svc: { key, size, mimeType }
    Svc->>DB: candidate.create(status=PENDING)
    alt duplicate email (P2002)
        DB-->>Svc: throw P2002
        Svc->>Stg: deleteObject(key)  %% rollback orphan
        Svc-->>Ctrl: ConflictException (409)
    else ok
        DB-->>Svc: Candidate row
        Svc->>Q: add('process-application', { candidateId }, { jobId: candidateId })
        Q-->>Svc: Job
        Svc-->>Ctrl: { candidate, jobId }
        Ctrl-->>C: 201 { id, status: PENDING, jobId, ... }
    end

    Note over Q,W: Async — outside request lifetime
    Q->>W: process(job)
    W->>DB: update(status=PROCESSING)
    W->>Stg: getObject(resumeKey)
    Stg-->>W: { body, size, mimeType }
    W->>DB: update(status=PROCESSED, processingNotes)
    W->>N: sendApplicationReceived(candidate)
```

## 3. Module boundaries

The application is composed of small Nest modules. Each module owns a single concern; cross-module wiring goes through interfaces (or DI tokens) so individual pieces can be swapped without rewrites.

```mermaid
flowchart TB
    AppModule --> ConfigModule
    AppModule --> PrismaModule
    AppModule --> StorageModule
    AppModule --> NotificationsModule
    AppModule --> CandidatesModule
    CandidatesModule --> QueueModule

    PrismaModule -.exports.-> PrismaService
    StorageModule -.exports.-> StorageService
    NotificationsModule -.exports.-> NotificationsService
    QueueModule -.exports.-> BullModule

    CandidatesModule --> CandidatesController
    CandidatesModule --> CandidatesService
    CandidatesModule --> CandidateProcessor
```

| Module | Path | Responsibility |
| --- | --- | --- |
| `AppModule` | [src/app.module.ts](src/app.module.ts) | Composition root |
| `ConfigModule` | [src/config/configuration.ts](src/config/configuration.ts) | Typed env access |
| `PrismaModule` | [src/prisma/prisma.module.ts](src/prisma/prisma.module.ts) | DB lifecycle (`$connect`/`$disconnect`) |
| `StorageModule` | [src/storage/storage.module.ts](src/storage/storage.module.ts) | Binds the `StorageService` interface to a concrete implementation |
| `QueueModule` | [src/queue/queue.module.ts](src/queue/queue.module.ts) | BullMQ root + queue registration |
| `NotificationsModule` | [src/notifications/notifications.module.ts](src/notifications/notifications.module.ts) | Outbound notifications |
| `CandidatesModule` | [src/candidates/candidates.module.ts](src/candidates/candidates.module.ts) | HTTP controller, orchestration service, background processor |

## 4. Data model

A single `Candidate` row captures both the submission and its processing state. The status field is the canonical state machine and is the only field flipped by the worker.

```mermaid
erDiagram
    CANDIDATE {
        string id PK "uuid"
        string fullName
        string email UK
        string phone "nullable"
        string position
        int yearsOfExperience "nullable"
        string resumeKey "opaque storage key, e.g. resumes/uuid.pdf"
        string resumeMimeType
        int resumeSize
        CandidateStatus status "PENDING | PROCESSING | PROCESSED | FAILED"
        string processingNotes "nullable, set by worker"
        datetime createdAt
        datetime updatedAt
    }
```

State machine driven by `CandidateProcessor`:

```mermaid
stateDiagram-v2
    [*] --> PENDING: POST /api/candidates
    PENDING --> PROCESSING: worker picks job
    PROCESSING --> PROCESSED: file read + notes saved + notification sent
    PROCESSING --> PENDING: throw -> BullMQ retry (backoff)
    PROCESSING --> FAILED: final attempt fails
    PROCESSED --> [*]
    FAILED --> [*]
```

Schema source: [prisma/schema.prisma](prisma/schema.prisma). Indexes on `status` and `createdAt` cover the common "list recent" / "find pending" access patterns.

## 5. Key design decisions

### 5.1 Why a queue instead of inline processing?

The synchronous part of a submission — accept, validate, store, persist, ack — should always be fast and predictable. Anything else (parsing resumes, sending mail, calling an ATS, scoring a candidate) is variable-latency and needs retries. Pushing those into BullMQ:

- keeps p99 of the API low
- decouples reliability concerns: the worker can crash, retry, or be redeployed without affecting submissions
- makes it trivial to scale workers horizontally later without touching the API

The job payload is intentionally just `{ candidateId }`. The worker re-reads the row so it always operates on the freshest data and the queue isn't full of stale snapshots. Job IDs are set to the `candidateId` so duplicate submissions cannot enqueue duplicate work.

### 5.2 Storage abstraction

Resume bytes go through a `StorageService` interface ([src/storage/storage.service.ts](src/storage/storage.service.ts)) shaped after the S3 SDK (`putObject` / `getObject` / `deleteObject` / `getSignedUrl`). The default binding is `LocalStorageService` ([src/storage/local-storage.service.ts](src/storage/local-storage.service.ts)) which writes to `./uploads` plus a sibling `*.meta.json` file (so we can echo `ContentType` back the way S3 does).

Swapping to real S3 / MinIO is one file: implement the interface with the AWS SDK and rebind it in `StorageModule`. Nothing in `CandidatesService` or `CandidateProcessor` changes.

The resolver also rejects `..` traversal — important even for a "mock" since the key is partly client-controlled (file extension).

### 5.3 Upload-then-rollback ordering

On submit we `putObject` first, then `candidate.create`. If the DB rejects (e.g. duplicate email -> Prisma `P2002`), we delete the just-uploaded object before re-throwing as a `ConflictException`. This prevents orphaned bytes accumulating on the storage backend. The reverse ordering (DB first) would create the opposite orphan: a row pointing at a key that doesn't exist, which is harder to detect.

### 5.4 Validation in two layers

1. **`class-validator` on the DTO** ([create-candidate.dto.ts](src/candidates/dto/create-candidate.dto.ts)) handles text fields — required, email shape, phone regex, integer bounds.
2. **`ParseFilePipeBuilder`** in the controller handles the file — required, max size, mime allowlist via regex.

A second explicit mime-type check after the pipe guards against a permissive regex match. Magic-byte validation is intentionally disabled (`skipMagicNumbersValidation: true`) — the explicit mime allowlist is enough for this scope and makes it trivial to use any binary in tests.

### 5.5 Failure handling in the worker

`CandidateProcessor.process` is allowed to throw. BullMQ owns the retry policy (`attempts: 3`, exponential backoff 2s base, configured in [QueueModule](src/queue/queue.module.ts)). The `@OnWorkerEvent('failed')` hook only flips the row to `FAILED` once `attemptsMade >= attempts`, leaving transient errors as `PROCESSING` so an operator can see what's actually stuck.

### 5.6 Configuration

All runtime knobs come from `.env` and are loaded once into a typed namespace via [src/config/configuration.ts](src/config/configuration.ts) so consumers use `config.get<number>('redis.port')` instead of touching `process.env` directly. This makes overrides in tests trivial and keeps env parsing in exactly one place.

## 6. Deployment topology

For local development, all dependencies live in `docker-compose.yml`:

```mermaid
flowchart LR
    Dev[Developer Laptop]
    Dev -->|npm run start:dev| Node[Node Process]
    Node -->|tcp 5432| Postgres[("postgres:16-alpine")]
    Node -->|tcp 6379| Redis[("redis:7-alpine")]
    Node -->|fs| Uploads[("./uploads")]
```

A production deployment would typically:

- run the API and worker as **separate processes** sharing the same image (today they're in one process for simplicity; the `@Processor` could be split out by gating its registration on an env flag)
- swap `LocalStorageService` for an S3-backed implementation
- swap `NotificationsService` for an SES / Mailgun / SendGrid client
- back PostgreSQL and Redis with managed services (RDS / ElastiCache / Upstash)
- run multiple workers behind the same queue for horizontal throughput

## 7. Testing strategy

```mermaid
flowchart LR
    subgraph Unit
        SvcSpec[candidates.service.spec.ts]
        ProcSpec[candidate.processor.spec.ts]
    end
    subgraph e2e
        E2E[candidates.e2e-spec.ts<br/>supertest + mocked DB/Storage/Queue]
    end

    SvcSpec --> CandidatesService
    ProcSpec --> CandidateProcessor
    E2E --> CandidatesController
```

- **Unit tests** mock `PrismaService`, `StorageService`, the queue, and `NotificationsService` directly — they verify orchestration (file stored, row created, job enqueued, status transitions, rollback on duplicate email, `FAILED` only on final attempt).
- **e2e tests** run against the real Nest HTTP layer with the same providers mocked. They do **not** instantiate the BullMQ worker (which would require a live Redis connection on init), so they're hermetic — `npm run test:e2e` works without any Docker services.
- For full-stack validation against real Postgres/Redis, `docker compose up -d` and run the API manually; the `curl` example in the [README](README.md) exercises the whole pipeline end-to-end.

## 8. Extension points

| Want to ... | Touch this |
| --- | --- |
| Use real S3 / MinIO | Add `S3StorageService` implementing `StorageService`, rebind in `StorageModule` |
| Use real email | Replace `NotificationsService` body with SES/Mailgun client |
| Add resume parsing (PDF text, NER) | Extend `CandidateProcessor.process` between `getObject` and the final `update` |
| Add a second job (e.g. background scoring) | Add a new job name to the same queue or register a second queue in `QueueModule` |
| Split API and worker processes | Gate `CandidateProcessor` registration behind an env flag in `CandidatesModule` |
| Add auth | Add a `@nestjs/passport` guard on `CandidatesController` |
| Switch DB | Change `provider` in `prisma/schema.prisma` and update `DATABASE_URL` |
