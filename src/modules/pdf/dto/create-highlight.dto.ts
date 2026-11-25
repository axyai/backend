import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  ValidateBy,
  ValidateIf,
} from 'class-validator';

/** A hex color, or one of the reader's six named highlight colors. */
const COLOR = /^(#[0-9a-fA-F]{3,8}|yellow|green|blue|red|purple|orange)$/;
const COLOR_MESSAGE =
  'The color must be yellow, green, blue, red, purple, orange, or a hex color such as #fbbf24.';

/** A highlight's rectangles as percentages of its page: at most 200, each inside the page (0 to 100), with no negative size. */
function IsPageRects() {
  return ValidateBy({
    name: 'isPageRects',
    validator: {
      validate: (value: unknown) =>
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= 200 &&
        value.every((rect) => {
          if (!rect || typeof rect !== 'object') return false;
          const r = rect as Record<string, unknown>;
          return (['x', 'y', 'width', 'height'] as const).every(
            (key) =>
              typeof r[key] === 'number' &&
              Number.isFinite(r[key]) &&
              r[key] >= -1 &&
              r[key] <= 101,
          );
        }),
      defaultMessage: () =>
        'Give the highlight its rectangles on the page: up to 200, each with x, y, width, and height as percentages of the page from 0 to 100.',
    },
  });
}

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Checked as one value rather than as a nested object, so its message reads as a sentence instead of being prefixed with a property path; the service copies only these four numbers. */
function IsBoundingBox() {
  return ValidateBy({
    name: 'isBoundingBox',
    validator: {
      validate: (value: unknown) => {
        if (!value || typeof value !== 'object') return false;
        const box = value as Record<string, unknown>;
        return (['x', 'y', 'width', 'height'] as const).every(
          (key) =>
            typeof box[key] === 'number' &&
            Number.isFinite(box[key]) &&
            (key === 'x' || key === 'y' || box[key] >= 0),
        );
      },
      defaultMessage: () =>
        'Give the highlight a box on the page: x, y, width, and height as numbers, with no negative size.',
    },
  });
}

/** A new highlight on a PDF. Its author is the signed-in person, never a field in the body. */
export class CreateHighlightDto {
  @IsUUID('all', { message: 'Say which PDF the highlight is on.' })
  pdfId: string;

  @IsInt({ message: 'The page number must be a whole number.' })
  @Min(1, { message: 'Page numbers start at 1.' })
  pageNumber: number;

  @IsString({ message: 'Select some text to highlight.' })
  @IsNotEmpty({ message: 'Select some text to highlight.' })
  @MaxLength(20000, {
    message: 'Keep a highlight under 20,000 characters.',
  })
  textContent: string;

  /** Required unless `rects` is sent, when the server works it out from them. */
  @ValidateIf(
    (o: CreateHighlightDto) =>
      o.rects === undefined || o.boundingBox !== undefined,
  )
  @IsBoundingBox()
  boundingBox?: BoundingBox;

  @IsOptional()
  @IsPageRects()
  rects?: BoundingBox[];

  @IsOptional()
  @Matches(COLOR, { message: COLOR_MESSAGE })
  color?: string;

  @IsOptional()
  @IsString({ message: 'The note must be text.' })
  @MaxLength(5000, { message: 'Keep the note under 5,000 characters.' })
  note?: string;

  @IsOptional()
  @IsBoolean({ message: 'isComment must be true or false.' })
  isComment?: boolean;
}

export class UpdateHighlightDto {
  @IsOptional()
  @Matches(COLOR, { message: COLOR_MESSAGE })
  color?: string;

  @IsOptional()
  @IsString({ message: 'The note must be text.' })
  @MaxLength(5000, { message: 'Keep the note under 5,000 characters.' })
  note?: string | null;

  @IsOptional()
  @IsBoolean({ message: 'is_comment must be true or false.' })
  is_comment?: boolean;
}
