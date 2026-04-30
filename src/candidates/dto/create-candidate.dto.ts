import { Type } from 'class-transformer';
import {
  IsEmail,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';

export class CreateCandidateDto {
  @IsString()
  @Length(1, 200)
  fullName!: string;

  @IsEmail()
  email!: string;

  @IsOptional()
  @IsString()
  @Matches(/^[+\d][\d\s().-]{4,30}$/, {
    message: 'phone must be a valid phone number',
  })
  phone?: string;

  @IsString()
  @Length(1, 200)
  position!: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(80)
  yearsOfExperience?: number;
}
