/**
 * The bodies of the flashcard routes (cards.controller.ts), each field checked with a message in plain words.
 */
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  ValidateBy,
} from 'class-validator';

/** The longest side of a card, in characters. */
export const MAX_CARD_SIDE = 4_000;
/** The most cards one request saves. */
export const MAX_CARDS_PER_SAVE = 50;

/** Each card has a front and a back of text, neither empty nor over the limit. Checked as one rule, so a refusal reads as one sentence rather than with each card's path in front of it. */
function IsCardList() {
  return ValidateBy({
    name: 'isCardList',
    validator: {
      validate: (value: unknown) =>
        Array.isArray(value) &&
        value.every((entry) => {
          if (!entry || typeof entry !== 'object') return false;
          const card = entry as Record<string, unknown>;
          return [card.front, card.back].every(
            (side) =>
              typeof side === 'string' &&
              side.trim().length > 0 &&
              side.length <= MAX_CARD_SIDE,
          );
        }),
      defaultMessage: () =>
        `Each card needs a front and a back, each between 1 and ${MAX_CARD_SIDE.toLocaleString('en-US')} characters.`,
    },
  });
}

/** A card's two sides, as saved. */
export class CardSidesDto {
  @IsString({ message: 'A card has a front.' })
  @Length(1, MAX_CARD_SIDE, {
    message: `A card's front is between 1 and ${MAX_CARD_SIDE.toLocaleString('en-US')} characters.`,
  })
  front: string;

  @IsString({ message: 'A card has a back.' })
  @Length(1, MAX_CARD_SIDE, {
    message: `A card's back is between 1 and ${MAX_CARD_SIDE.toLocaleString('en-US')} characters.`,
  })
  back: string;
}

/** `POST /cards`: cards to save, and the chat they came from when there is one. */
export class SaveCardsDto {
  @IsArray({ message: 'Send the cards as a list.' })
  @ArrayMinSize(1, { message: 'Send at least one card.' })
  @ArrayMaxSize(MAX_CARDS_PER_SAVE, {
    message: `Save at most ${MAX_CARDS_PER_SAVE} cards at once.`,
  })
  @IsCardList()
  cards: CardSidesDto[];

  @IsOptional()
  @IsUUID('all', { message: 'chat_id must be the id of a chat.' })
  chat_id?: string;
}

/** `PATCH /cards/:id`: a new front, back, or both. */
export class EditCardDto {
  @IsOptional()
  @IsString({ message: 'A card has a front.' })
  @Length(1, MAX_CARD_SIDE, {
    message: `A card's front is between 1 and ${MAX_CARD_SIDE.toLocaleString('en-US')} characters.`,
  })
  front?: string;

  @IsOptional()
  @IsString({ message: 'A card has a back.' })
  @Length(1, MAX_CARD_SIDE, {
    message: `A card's back is between 1 and ${MAX_CARD_SIDE.toLocaleString('en-US')} characters.`,
  })
  back?: string;
}

/** `POST /cards/:id/review`: how well it was remembered. */
export class ReviewCardDto {
  @IsIn([1, 2, 3, 4], {
    message: 'Rate a card 1 (Again), 2 (Hard), 3 (Good), or 4 (Easy).',
  })
  rating: 1 | 2 | 3 | 4;
}
