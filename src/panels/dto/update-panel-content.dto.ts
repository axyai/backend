import {
  IsBoolean,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

/** A save of a panel's content. Who saved it is the signed-in person, never a field in the body. Whether it rewrites the working version or starts a new one is the server's rule (version-rule.ts). */
export class UpdatePanelContentDto {
  @IsObject({ message: 'The panel content must be an object.' })
  content: Record<string, unknown>;

  /** "Save a version": the save is sealed as a version of its own, and the next save starts a new one. */
  @IsOptional()
  @IsBoolean({ message: 'checkpoint must be true or false.' })
  checkpoint?: boolean;

  /** The revision the browser last read (from the panel or from its last save). When someone else saved since, the save is refused with 409 and nothing is written. */
  @IsOptional()
  @IsString({ message: 'base must be the revision you last read.' })
  @MaxLength(100, { message: 'That revision is too long.' })
  base?: string;
}
