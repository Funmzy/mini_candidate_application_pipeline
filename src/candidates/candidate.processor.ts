import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { CandidateStatus } from '@prisma/client';
import { Job } from 'bullmq';
import * as path from 'path';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  CANDIDATE_QUEUE,
  PROCESS_APPLICATION_JOB,
  ProcessApplicationJobData,
} from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';

@Processor(CANDIDATE_QUEUE)
export class CandidateProcessor extends WorkerHost {
  private readonly logger = new Logger(CandidateProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationsService,
  ) {
    super();
  }

  async process(
    job: Job<ProcessApplicationJobData>,
  ): Promise<{ status: CandidateStatus }> {
    if (job.name !== PROCESS_APPLICATION_JOB) {
      this.logger.warn(`Ignoring unknown job name: ${job.name}`);
      return { status: CandidateStatus.PENDING };
    }

    const { candidateId } = job.data;
    this.logger.log(
      `Processing candidate ${candidateId} (attempt ${job.attemptsMade + 1})`,
    );

    const candidate = await this.prisma.candidate.findUnique({
      where: { id: candidateId },
    });
    if (!candidate) {
      throw new Error(`Candidate ${candidateId} not found`);
    }

    await this.prisma.candidate.update({
      where: { id: candidateId },
      data: { status: CandidateStatus.PROCESSING },
    });

    const object = await this.storage.getObject(candidate.resumeKey);
    const ext =
      path.extname(candidate.resumeKey).replace(/^\./, '') || 'unknown';
    const notes = `Parsed resume: bytes=${object.size}, ext=${ext}, mime=${object.mimeType}`;

    const updated = await this.prisma.candidate.update({
      where: { id: candidateId },
      data: {
        status: CandidateStatus.PROCESSED,
        processingNotes: notes,
      },
    });

    await this.notifications.sendApplicationReceived(updated);

    this.logger.log(`Processed candidate ${candidateId}`);
    return { status: CandidateStatus.PROCESSED };
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessApplicationJobData>,
    err: Error,
  ): Promise<void> {
    const attemptsMade = job.attemptsMade;
    const maxAttempts = job.opts.attempts ?? 1;
    this.logger.error(
      `Job ${job.id} for candidate ${job.data.candidateId} failed (attempt ${attemptsMade}/${maxAttempts}): ${err.message}`,
    );

    if (attemptsMade >= maxAttempts) {
      try {
        await this.prisma.candidate.update({
          where: { id: job.data.candidateId },
          data: {
            status: CandidateStatus.FAILED,
            processingNotes: `Failed after ${attemptsMade} attempts: ${err.message}`,
          },
        });
      } catch (updateErr) {
        this.logger.error(
          `Failed to mark candidate ${job.data.candidateId} as FAILED: ${(updateErr as Error).message}`,
        );
      }
    }
  }
}
