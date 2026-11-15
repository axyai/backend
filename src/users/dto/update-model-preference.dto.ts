import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';

export class UpdateModelPreferenceDto {
  @IsOptional()
  @IsBoolean({ message: 'is_enabled must be true or false.' })
  is_enabled?: boolean;

  @IsOptional()
  @IsInt({ message: 'display_order must be a whole number.' })
  @Min(0, { message: 'display_order cannot be negative.' })
  @Max(1000, { message: 'display_order can be at most 1000.' })
  display_order?: number;
}
