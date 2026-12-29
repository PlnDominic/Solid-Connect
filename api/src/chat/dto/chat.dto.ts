import { IsIn, IsNumber, IsOptional, IsString, IsUUID, IsUrl, Max, MaxLength, Min, MinLength } from 'class-validator';

export class SendMessageDto {
  // Optional now - an image-only message has none. Service-layer
  // validation still rejects a message with neither.
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  text?: string;

  @IsOptional()
  @IsUrl()
  imageUrl?: string;

  @IsOptional()
  @IsUrl()
  audioUrl?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(3600)
  audioDurationSeconds?: number;
}

export class CreateThreadDto {
  @IsOptional()
  @IsUUID()
  requestId?: string;

  @IsOptional()
  @IsUUID()
  jobId?: string;

  @IsUUID()
  peerId!: string;

  @IsIn(['customer', 'provider'])
  asRole!: 'customer' | 'provider';
}
