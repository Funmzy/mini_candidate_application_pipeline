import { InjectQueue } from '@nestjs/bullmq';
import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Candidate, CandidateStatus, Prisma } from '@prisma/client';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { PrismaService } from '../prisma/prisma.service';
import {
  CANDIDATE_QUEUE,
  PROCESS_APPLICATION_JOB,
  ProcessApplicationJobData,
} from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { CreateCandidateDto } from './dto/create-candidate.dto';

export interface SubmitApplicationFile {
  buffer: Buffer;
  originalName: string;
  mimeType: string;
  size: number;
}

export interface SubmitApplicationResult {
  candidate: Candidate;
  jobId: string;
}

@Injectable()
export class CandidatesService {
  private readonly logger = new Logger(CandidatesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    @InjectQueue(CANDIDATE_QUEUE)
    private readonly queue: Queue<ProcessApplicationJobData>,
  ) {}

  async submitApplication(
    dto: CreateCandidateDto,
    file: SubmitApplicationFile,
  ): Promise<SubmitApplicationResult> {
    const ext = (path.extname(file.originalName) || '').toLowerCase();
    const resumeKey = `resumes/${randomUUID()}${ext}`;

    await this.storage.putObject(resumeKey, file.buffer, file.mimeType);

    let candidate: Candidate;
    try {
      candidate = await this.prisma.candidate.create({
        data: {
          fullName: dto.fullName,
          email: dto.email,
          phone: dto.phone,
          position: dto.position,
          yearsOfExperience: dto.yearsOfExperience,
          resumeKey,
          resumeMimeType: file.mimeType,
          resumeSize: file.size,
          status: CandidateStatus.PENDING,
        },
      });
    } catch (err) {
      // Roll back the orphaned upload before re-throwing.
      await this.storage.deleteObject(resumeKey).catch((cleanupErr) => {
        this.logger.warn(
          `Failed to clean up orphaned upload ${resumeKey}: ${(cleanupErr as Error).message}`,
        );
      });

      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException(
          'A candidate with this email already exists',
        );
      }
      throw err;
    }

    const job = await this.queue.add(
      PROCESS_APPLICATION_JOB,
      { candidateId: candidate.id },
      { jobId: candidate.id },
    );

    this.logger.log(
      `Submitted candidate id=${candidate.id} email=${candidate.email} jobId=${job.id}`,
    );

    return { candidate, jobId: String(job.id) };
  }

  async findOne(id: string): Promise<Candidate> {
    const candidate = await this.prisma.candidate.findUnique({ where: { id } });
    if (!candidate) {
      throw new NotFoundException(`Candidate ${id} not found`);
    }
    return candidate;
  }

  async findAll(): Promise<Candidate[]> {
    return this.prisma.candidate.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  }
}
