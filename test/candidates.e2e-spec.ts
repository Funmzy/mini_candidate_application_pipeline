import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { CandidateStatus } from '@prisma/client';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { CandidatesController } from '../src/candidates/candidates.controller';
import { CandidatesService } from '../src/candidates/candidates.service';
import configuration from '../src/config/configuration';
import { PrismaService } from '../src/prisma/prisma.service';
import { CANDIDATE_QUEUE } from '../src/queue/queue.constants';
import { StorageService } from '../src/storage/storage.service';

interface FakeCandidateRow {
  id: string;
  fullName: string;
  email: string;
  phone: string | null;
  position: string;
  yearsOfExperience: number | null;
  resumeKey: string;
  resumeMimeType: string;
  resumeSize: number;
  status: CandidateStatus;
  processingNotes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

describe('Candidates (e2e)', () => {
  let app: INestApplication<App>;
  const rows: FakeCandidateRow[] = [];
  const queueAdd = jest.fn().mockResolvedValue({ id: 'job-1' });
  const storagePut = jest.fn();
  const storageDelete = jest.fn().mockResolvedValue(undefined);

  const prismaMock = {
    candidate: {
      create: jest.fn(({ data }: { data: Partial<FakeCandidateRow> }) => {
        const row: FakeCandidateRow = {
          id: randomUUID(),
          processingNotes: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          phone: null,
          yearsOfExperience: null,
          fullName: '',
          email: '',
          position: '',
          resumeKey: '',
          resumeMimeType: '',
          resumeSize: 0,
          status: CandidateStatus.PENDING,
          ...data,
        };
        rows.push(row);
        return Promise.resolve(row);
      }),
      findUnique: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(rows.find((r) => r.id === where.id) ?? null),
      ),
      findMany: jest.fn(() => Promise.resolve([...rows])),
    },
  };

  const storageMock = {
    putObject: storagePut.mockImplementation(
      (key: string, body: Buffer, mimeType: string) =>
        Promise.resolve({ key, size: body.length, mimeType }),
    ),
    getObject: jest.fn(),
    deleteObject: storageDelete,
    getSignedUrl: jest.fn().mockResolvedValue('file:///mock'),
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [configuration] }),
      ],
      controllers: [CandidatesController],
      providers: [
        CandidatesService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: StorageService, useValue: storageMock },
        {
          provide: getQueueToken(CANDIDATE_QUEUE),
          useValue: { add: queueAdd },
        },
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('POST /api/candidates accepts a multipart submission, stores file, persists row, enqueues job', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/candidates')
      .field('fullName', 'Ada Lovelace')
      .field('email', 'ada@example.com')
      .field('position', 'Software Engineer')
      .field('yearsOfExperience', '5')
      .attach('resume', Buffer.from('%PDF-1.4 mock contents'), {
        filename: 'resume.pdf',
        contentType: 'application/pdf',
      });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      fullName: 'Ada Lovelace',
      email: 'ada@example.com',
      status: CandidateStatus.PENDING,
      jobId: 'job-1',
    });
    expect(res.body.resume.key).toMatch(/^resumes\/[0-9a-f-]+\.pdf$/i);

    expect(storagePut).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(queueAdd).toHaveBeenCalledWith(
      'process-application',
      { candidateId: rows[0].id },
      { jobId: rows[0].id },
    );
  });

  it('POST /api/candidates rejects unsupported file types', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/candidates')
      .field('fullName', 'Bob Smith')
      .field('email', 'bob@example.com')
      .field('position', 'Engineer')
      .attach('resume', Buffer.from('hello'), {
        filename: 'note.txt',
        contentType: 'text/plain',
      });

    expect(res.status).toBe(400);
  });

  it('POST /api/candidates rejects invalid email', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/candidates')
      .field('fullName', 'Eve')
      .field('email', 'not-an-email')
      .field('position', 'Engineer')
      .attach('resume', Buffer.from('%PDF'), {
        filename: 'r.pdf',
        contentType: 'application/pdf',
      });

    expect(res.status).toBe(400);
  });

  it('GET /api/candidates/:id returns the persisted row', async () => {
    const id = rows[0].id;
    const res = await request(app.getHttpServer()).get(`/api/candidates/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.id).toBe(id);
    expect(res.body.email).toBe('ada@example.com');
  });
});
