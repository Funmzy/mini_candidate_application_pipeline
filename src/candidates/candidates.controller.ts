import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseFilePipeBuilder,
  ParseUUIDPipe,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileInterceptor } from '@nestjs/platform-express';
import { Candidate } from '@prisma/client';
import { CandidatesService } from './candidates.service';
import { CreateCandidateDto } from './dto/create-candidate.dto';

const ACCEPTED_MIMES = [
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

interface CandidateResponse {
  id: string;
  fullName: string;
  email: string;
  phone: string | null;
  position: string;
  yearsOfExperience: number | null;
  status: Candidate['status'];
  resume: { key: string; mimeType: string; size: number };
  processingNotes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface SubmitResponse extends CandidateResponse {
  jobId: string;
}

@Controller('candidates')
export class CandidatesController {
  private readonly maxUploadBytes: number;

  constructor(
    private readonly candidates: CandidatesService,
    config: ConfigService,
  ) {
    this.maxUploadBytes =
      config.get<number>('storage.maxUploadBytes') ?? 5 * 1024 * 1024;
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @UseInterceptors(FileInterceptor('resume'))
  async submit(
    @Body() dto: CreateCandidateDto,
    @UploadedFile(
      new ParseFilePipeBuilder()
        .addFileTypeValidator({
          fileType: /pdf|msword|wordprocessingml/,
          skipMagicNumbersValidation: true,
        })
        .addMaxSizeValidator({ maxSize: 5 * 1024 * 1024 })
        .build({
          fileIsRequired: true,
          errorHttpStatusCode: HttpStatus.BAD_REQUEST,
        }),
    )
    file: Express.Multer.File,
  ): Promise<SubmitResponse> {
    if (!ACCEPTED_MIMES.includes(file.mimetype)) {
      throw new BadRequestException(
        `Unsupported resume mime type: ${file.mimetype}. Allowed: ${ACCEPTED_MIMES.join(', ')}`,
      );
    }
    if (file.size > this.maxUploadBytes) {
      throw new BadRequestException(
        `Resume exceeds max size of ${this.maxUploadBytes} bytes`,
      );
    }

    const { candidate, jobId } = await this.candidates.submitApplication(dto, {
      buffer: file.buffer,
      originalName: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
    });

    return { ...this.toResponse(candidate), jobId };
  }

  @Get()
  async list(): Promise<CandidateResponse[]> {
    const rows = await this.candidates.findAll();
    return rows.map((c) => this.toResponse(c));
  }

  @Get(':id')
  async getOne(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<CandidateResponse> {
    const candidate = await this.candidates.findOne(id);
    return this.toResponse(candidate);
  }

  private toResponse(c: Candidate): CandidateResponse {
    return {
      id: c.id,
      fullName: c.fullName,
      email: c.email,
      phone: c.phone,
      position: c.position,
      yearsOfExperience: c.yearsOfExperience,
      status: c.status,
      resume: {
        key: c.resumeKey,
        mimeType: c.resumeMimeType,
        size: c.resumeSize,
      },
      processingNotes: c.processingNotes,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  }
}
