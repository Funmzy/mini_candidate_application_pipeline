import { Test, TestingModule } from '@nestjs/testing';
import { CandidateStatus } from '@prisma/client';
import { Job } from 'bullmq';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { PROCESS_APPLICATION_JOB } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { CandidateProcessor } from './candidate.processor';

describe('CandidateProcessor', () => {
  let processor: CandidateProcessor;
  let prisma: { candidate: { findUnique: jest.Mock; update: jest.Mock } };
  let storage: { getObject: jest.Mock };
  let notifications: { sendApplicationReceived: jest.Mock };

  const candidateRow = {
    id: 'c-1',
    fullName: 'Ada',
    email: 'ada@example.com',
    phone: null,
    position: 'Engineer',
    yearsOfExperience: null,
    resumeKey: 'resumes/x.pdf',
    resumeMimeType: 'application/pdf',
    resumeSize: 100,
    status: CandidateStatus.PENDING,
    processingNotes: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  function makeJob(overrides: Partial<Job> = {}): Job {
    return {
      id: 'job-1',
      name: PROCESS_APPLICATION_JOB,
      data: { candidateId: 'c-1' },
      attemptsMade: 0,
      opts: { attempts: 3 },
      ...overrides,
    } as unknown as Job;
  }

  beforeEach(async () => {
    prisma = {
      candidate: {
        findUnique: jest.fn().mockResolvedValue(candidateRow),
        update: jest
          .fn()
          .mockImplementation(({ data }: { data: Record<string, unknown> }) =>
            Promise.resolve({ ...candidateRow, ...data }),
          ),
      },
    };
    storage = {
      getObject: jest.fn().mockResolvedValue({
        body: Buffer.from('%PDF'),
        size: 4,
        mimeType: 'application/pdf',
      }),
    };
    notifications = {
      sendApplicationReceived: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CandidateProcessor,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: storage },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();

    processor = module.get(CandidateProcessor);
  });

  it('transitions PENDING -> PROCESSING -> PROCESSED and sends notification', async () => {
    const result = await processor.process(makeJob());

    expect(prisma.candidate.findUnique).toHaveBeenCalledWith({
      where: { id: 'c-1' },
    });
    expect(prisma.candidate.update).toHaveBeenNthCalledWith(1, {
      where: { id: 'c-1' },
      data: { status: CandidateStatus.PROCESSING },
    });
    expect(prisma.candidate.update).toHaveBeenNthCalledWith(2, {
      where: { id: 'c-1' },
      data: expect.objectContaining({
        status: CandidateStatus.PROCESSED,
        processingNotes: expect.stringContaining('bytes=4'),
      }),
    });
    expect(notifications.sendApplicationReceived).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: CandidateStatus.PROCESSED });
  });

  it('throws when candidate row is missing (BullMQ will retry)', async () => {
    prisma.candidate.findUnique.mockResolvedValue(null);
    await expect(processor.process(makeJob())).rejects.toThrow(
      'Candidate c-1 not found',
    );
  });

  it('marks candidate FAILED on final failed attempt', async () => {
    const job = makeJob({ attemptsMade: 3 });
    await processor.onFailed(job, new Error('storage exploded'));

    expect(prisma.candidate.update).toHaveBeenCalledWith({
      where: { id: 'c-1' },
      data: expect.objectContaining({
        status: CandidateStatus.FAILED,
        processingNotes: expect.stringContaining('storage exploded'),
      }),
    });
  });

  it('does not mark FAILED while retries remain', async () => {
    const job = makeJob({ attemptsMade: 1 });
    await processor.onFailed(job, new Error('transient'));
    expect(prisma.candidate.update).not.toHaveBeenCalled();
  });
});
