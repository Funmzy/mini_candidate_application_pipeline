import { Injectable, Logger } from '@nestjs/common';
import { Candidate } from '@prisma/client';

/**
 * Mock notifier. In production this would dispatch via SES, Mailgun,
 * SendGrid, etc. For now we just emit a structured log so the swap-in
 * point is obvious.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  sendApplicationReceived(candidate: Candidate): Promise<void> {
    this.logger.log(
      JSON.stringify({
        type: 'email',
        template: 'application-received',
        to: candidate.email,
        subject: `Thanks for applying, ${candidate.fullName}!`,
        candidateId: candidate.id,
        position: candidate.position,
      }),
    );
    return Promise.resolve();
  }
}
