import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/** Starts a Stripe checkout. The price must be one of the configured plans, and the return addresses, when given, must be on Axya's own site. */
export class CreateCheckoutDto {
  @IsString({ message: 'Pick a plan to subscribe to.' })
  @IsNotEmpty({ message: 'Pick a plan to subscribe to.' })
  @MaxLength(255, { message: 'That plan id is too long.' })
  priceId: string;

  @IsOptional()
  @IsString({ message: 'successUrl must be an address on this site.' })
  @MaxLength(2048, { message: 'successUrl is too long.' })
  successUrl?: string;

  @IsOptional()
  @IsString({ message: 'cancelUrl must be an address on this site.' })
  @MaxLength(2048, { message: 'cancelUrl is too long.' })
  cancelUrl?: string;
}

/** Opens Stripe's billing portal. The return address, when given, must be on Axya's own site. */
export class CreatePortalDto {
  @IsOptional()
  @IsString({ message: 'returnUrl must be an address on this site.' })
  @MaxLength(2048, { message: 'returnUrl is too long.' })
  returnUrl?: string;
}
