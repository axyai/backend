import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { trimTitle } from './create-panel.dto';

/** Only the title of a panel can be changed here; its chat and type are fixed when it is made, and its content has its own route. */
export class UpdatePanelDto {
  @Transform(trimTitle)
  @IsString({ message: 'Give the panel a title.' })
  @IsNotEmpty({ message: 'Give the panel a title.' })
  @MaxLength(200, { message: 'Keep the title under 200 characters.' })
  title: string;
}
