import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** What a person may change about their own profile. The email address, plan, and status are not here: email changes need a confirmation, and the plan comes only from Stripe. */
export class UpdateUserDto {
  @IsOptional()
  @IsString({ message: 'Enter your name.' })
  @IsNotEmpty({ message: 'Enter your name.' })
  @MaxLength(100, { message: 'Keep your name under 100 characters.' })
  full_name?: string;

  @IsOptional()
  @IsString({ message: 'Choose a username.' })
  @Matches(/^[a-zA-Z0-9_-]+$/, {
    message:
      'A username can only contain letters, numbers, underscores, and hyphens.',
  })
  @MaxLength(50, { message: 'Keep your username under 50 characters.' })
  username?: string;

  @IsOptional()
  @IsString({ message: 'The picture address must be text.' })
  @MaxLength(2048, { message: 'That picture address is too long.' })
  @Matches(/^(https?:\/\/\S+)?$/i, {
    message: 'The picture address must start with https://.',
  })
  avatar_url?: string;

  @IsOptional()
  @IsString({ message: 'Your bio must be text.' })
  @MaxLength(1000, { message: 'Keep your bio under 1,000 characters.' })
  bio?: string;
}

export class UpdateUserPreferencesDto {
  @IsOptional()
  @IsIn(['light', 'dark', 'system'], {
    message: 'The theme must be light, dark, or system.',
  })
  theme?: string;

  @IsOptional()
  @IsString({ message: 'The language must be a language code such as en.' })
  @MaxLength(16, { message: 'That language code is too long.' })
  language?: string;

  @IsOptional()
  @IsString({ message: 'The time zone must be a name such as Europe/Paris.' })
  @MaxLength(64, { message: 'That time zone name is too long.' })
  timezone?: string;

  @IsOptional()
  @IsBoolean({ message: 'notifications_enabled must be true or false.' })
  notifications_enabled?: boolean;

  @IsOptional()
  @IsBoolean({ message: 'email_notifications must be true or false.' })
  email_notifications?: boolean;

  @IsOptional()
  @IsInt({ message: 'The font size must be a whole number.' })
  @Min(12, { message: 'The font size must be at least 12.' })
  @Max(20, { message: 'The font size can be at most 20.' })
  font_size?: number;

  @IsOptional()
  @IsBoolean({ message: 'compact_mode must be true or false.' })
  compact_mode?: boolean;

  @IsOptional()
  @IsIn(['left', 'right'], {
    message: 'The sidebar position must be left or right.',
  })
  sidebar_position?: string;

  @IsOptional()
  @IsBoolean({ message: 'animations_enabled must be true or false.' })
  animations_enabled?: boolean;

  @IsOptional()
  @IsString({ message: 'The accent color must be text.' })
  @MaxLength(32, { message: 'That accent color is too long.' })
  accent_color?: string;
}

/** The one security setting a person sets directly. Two-factor settings have their own routes that check a code first. */
export class UpdateUserSecurityDto {
  @IsBoolean({ message: 'password_reset_required must be true or false.' })
  password_reset_required: boolean;
}

/** A six-digit code from an authenticator app. */
export class TwoFactorTokenDto {
  @IsString({ message: 'Enter the 6-digit code from your authenticator app.' })
  @Matches(/^\d{6}$/, {
    message: 'Enter the 6-digit code from your authenticator app.',
  })
  token: string;
}
