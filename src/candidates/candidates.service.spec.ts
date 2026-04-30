import { getQueueToken } from '@nestjs/bullmq';
import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { CandidateStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  CANDIDATE_QUEUE,
  PROCESS_APPLICATION_JOB,
} from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { CandidatesService, SubmitApplicationFile } from './candidates.service';
import { CreateCandidateDto } from './dto/create-candidate.dto';

describe('CandidatesService', () => {
  let service: CandidatesService;
  let prisma: {
    candidate: {
      create: jest.Mock;
      findUnique: jest.Mock;
      findMany: jest.Mock;
    };
  };
  let storage: { putObject: jest.Mock; deleteObject: jest.Mock };
  let queue: { add: jest.Mock };

  const dto: CreateCandidateDto = {
    fullName: 'Ada Lovelace',
    email: 'ada@example.com',
    phone: '+15551234567',
    position: 'Engineer',
    yearsOfExperience: 5,
  };

  const file: SubmitApplicationFile = {
    buffer: Buffer.from('%PDF-1.4 mock'),
    originalName: 'resume.pdf',
    mimeType: 'application/pdf',
    size: 13,
  };

  beforeEach(async () => {
    prisma = {
      candidate: {
        create: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn(),
      },
    };
    storage = {
      putObject: jest
        .fn()
        .mockResolvedValue({ key: 'k', size: 13, mimeType: 'application/pdf' }),
      deleteObject: jest.fn().mockResolvedValue(undefined),
    };
    queue = { add: jest.fn().mockResolvedValue({ id: 'job-1' }) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CandidatesService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: storage },
        { provide: getQueueToken(CANDIDATE_QUEUE), useValue: queue },
      ],
    }).compile();

    service = module.get(CandidatesService);
  });

  describe('submitApplication', () => {
    it('stores file, creates row as PENDING, and enqueues job', async () => {
      const created = {
        id: 'c-1',
        ...dto,
        resumeKey: 'resumes/x.pdf',
        resumeMimeType: file.mimeType,
        resumeSize: file.size,
        status: CandidateStatus.PENDING,
        processingNotes: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      prisma.candidate.create.mockResolvedValue(created);

      const result = await service.submitApplication(dto, file);

      expect(storage.putObject).toHaveBeenCalledTimes(1);
      const [putKey, putBody, putMime] = storage.putObject.mock.calls[0];
      expect(putKey).toMatch(/^resumes\/[0-9a-f-]+\.pdf$/i);
      expect(putBody).toBe(file.buffer);
      expect(putMime).toBe(file.mimeType);

      expect(prisma.candidate.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            email: dto.email,
            status: CandidateStatus.PENDING,
            resumeKey: putKey,
            resumeSize: file.size,
          }),
        }),
      );

      expect(queue.add).toHaveBeenCalledWith(
        PROCESS_APPLICATION_JOB,
        { candidateId: 'c-1' },
        { jobId: 'c-1' },
      );

      expect(result).toEqual({ candidate: created, jobId: 'job-1' });
    });

    it('throws ConflictException and cleans up upload on duplicate email', async () => {
      prisma.candidate.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'test',
        }),
      );

      await expect(service.submitApplication(dto, file)).rejects.toBeInstanceOf(
        ConflictException,
      );

      expect(storage.deleteObject).toHaveBeenCalledTimes(1);
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('rolls back upload on unknown DB error and re-throws', async () => {
      prisma.candidate.create.mockRejectedValue(new Error('boom'));

      await expect(service.submitApplication(dto, file)).rejects.toThrow(
        'boom',
      );

      expect(storage.deleteObject).toHaveBeenCalledTimes(1);
      expect(queue.add).not.toHaveBeenCalled();
    });
  });
});
