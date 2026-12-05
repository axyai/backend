import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CATEGORIES, DIGESTS } from '../notification-kinds';

export class MarkReadDto {
  @IsBoolean({ message: 'read must be true or false.' })
  read!: boolean;
}

export class ReadAllDto {
  @IsOptional()
  @IsIn(CATEGORIES, { message: 'That is not a notification category.' })
  category?: string;
}

/** Only what is sent changes; null clears quiet hours. Channels are checked against the categories by the service. */
export class UpdateNotificationSettingsDto {
  @IsOptional()
  @IsObject({
    message:
      'channels must name categories, each with in_app, email, and push.',
  })
  channels?: Record<string, Record<string, boolean>>;

  @IsOptional()
  @IsIn(DIGESTS, { message: 'digest must be now, hourly, or daily.' })
  digest?: string;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsInt({ message: 'quiet_start must be minutes after midnight.' })
  @Min(0)
  @Max(1439)
  quiet_start?: number | null;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsInt({ message: 'quiet_end must be minutes after midnight.' })
  @Min(0)
  @Max(1439)
  quiet_end?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  time_zone?: string;
}

class PushKeysDto {
  @IsString()
  @MaxLength(200)
  p256dh!: string;

  @IsString()
  @MaxLength(100)
  auth!: string;
}

/** A browser's PushSubscription as `toJSON()` gives it. */
export class PushSubscriptionDto {
  @IsString()
  @MaxLength(1000)
  endpoint!: string;

  @ValidateNested()
  @Type(() => PushKeysDto)
  keys!: PushKeysDto;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsNumber()
  expirationTime?: number | null;
}

export class PushEndpointDto {
  @IsString()
  @MaxLength(1000)
  endpoint!: string;
}

export class UnsubscribeDto {
  @IsOptional()
  @IsString()
  @MaxLength(600)
  token?: string;
}
