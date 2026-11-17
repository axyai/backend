import { Transform } from 'class-transformer';
import {
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { PANEL_TYPES } from '../panel-content';

/** Trims a title, so one of spaces reads as empty and is refused. */
export const trimTitle = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** Creates a panel beside a chat. Its creator is the signed-in person, never a field in the body. Without content it starts empty; with content (an answer's plot opened as a graph, say) that content is its first version, kept sealed. */
export class CreatePanelDto {
  @IsUUID('all', { message: 'Say which chat the panel belongs to.' })
  chat_id: string;

  @IsIn(PANEL_TYPES, {
    message: 'The panel type must be note, graph, whiteboard, or code.',
  })
  type: (typeof PANEL_TYPES)[number];

  @Transform(trimTitle)
  @IsString({ message: 'Give the panel a title.' })
  @IsNotEmpty({ message: 'Give the panel a title.' })
  @MaxLength(200, { message: 'Keep the title under 200 characters.' })
  title: string;

  @IsOptional()
  @IsObject({ message: 'The panel content must be an object.' })
  content?: Record<string, unknown>;
}
