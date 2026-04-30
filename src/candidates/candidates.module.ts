import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { CandidateProcessor } from './candidate.processor';
import { CandidatesController } from './candidates.controller';
import { CandidatesService } from './candidates.service';

@Module({
  imports: [QueueModule],
  controllers: [CandidatesController],
  providers: [CandidatesService, CandidateProcessor],
  exports: [CandidatesService],
})
export class CandidatesModule {}
