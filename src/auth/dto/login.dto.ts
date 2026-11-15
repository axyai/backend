import {
  IsEmail,
  IsString,
  IsNotEmpty,
  Matches,
  MaxLength,
} from 'class-validator';

export class LoginDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;
}

export class VerifyLoginDto {
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @IsNotEmpty()
  @Matches(/^\d{6}$/, {
    message: 'OTP must be a 6-digit number',
  })
  otp: string;
}

/** The second step of a sign-in for an account with two-factor on: the challenge from the email step, and a code from the authenticator app or one of the backup codes. */
export class VerifyTwoFactorDto {
  @IsString({ message: 'Start signing in again.' })
  @IsNotEmpty({ message: 'Start signing in again.' })
  @MaxLength(2000, { message: 'Start signing in again.' })
  challenge_token: string;

  @IsString({
    message: 'Enter the 6-digit code from your authenticator app.',
  })
  @Matches(/^(\d{6}|[A-Za-z0-9][A-Za-z0-9 -]{6,14}[A-Za-z0-9])$/, {
    message:
      'Enter the 6-digit code from your authenticator app, or one of your backup codes.',
  })
  code: string;
}

export class CheckUsernameDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^[a-zA-Z0-9_-]+$/, {
    message:
      'Username can only contain letters, numbers, underscores, and hyphens',
  })
  username: string;
}
