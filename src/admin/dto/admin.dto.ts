import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';

export class ConfirmDto {
  @IsString()
  @Matches(/^\s*\d{3}\s?\d{3}\s*$/, {
    message: 'Enter the six-digit code from your authenticator app.',
  })
  code: string;
}

export class DeleteAccountDto {
  /** The person's email address, typed out by the operator. */
  @IsString({ message: "Type the person's email address to confirm." })
  @Length(3, 254, { message: "Type the person's email address to confirm." })
  confirm: string;
}

export class AccessDto {
  @IsIn(['restricted', 'open'], {
    message: 'Choose either a list of domains or open to everyone.',
  })
  mode: 'restricted' | 'open';

  @IsOptional()
  @IsArray({ message: 'Send the domains as a list.' })
  @ArrayMaxSize(200, { message: 'Keep the list to 200 domains or fewer.' })
  @IsString({ each: true, message: 'Each domain must be text.' })
  @MaxLength(253, {
    each: true,
    message: 'A domain is at most 253 characters.',
  })
  domains?: string[];
}

export class SuspendDto {
  /** Why, for the audit log and the panel; the person is told only that the account is suspended and how to reach support. */
  @IsString({ message: 'Give a reason for the suspension.' })
  @Length(3, 500, { message: 'Give a reason of 3 to 500 characters.' })
  reason: string;
}

export class GrantAdminDto {
  @IsString({
    message: 'Type the address of the account to make an administrator.',
  })
  @Length(3, 254, {
    message: 'Type the address of the account to make an administrator.',
  })
  email: string;
}

/** A plan override as the panel sets it: only the limits and entitlements that differ from the plan (checked against common/plan-limits.ts by the service), a note, and an end. */
export class PlanOverrideDto {
  @IsOptional()
  @IsObject({
    message:
      'limits must name limits, each a whole number or null for unlimited.',
  })
  limits?: Record<string, number | null>;

  @IsOptional()
  @IsObject({
    message: 'entitlements must name entitlements, each true or false.',
  })
  entitlements?: Record<string, boolean>;

  @IsOptional()
  @IsString()
  @MaxLength(500, { message: 'Keep the note to 500 characters.' })
  note?: string | null;

  @IsOptional()
  @IsISO8601({}, { message: 'expires_at must be a date and time.' })
  expires_at?: string | null;
}
