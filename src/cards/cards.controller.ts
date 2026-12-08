import {
  Body,
  Controller,
  NotFoundException,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
} from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { CardsService } from './cards.service';
import { EditCardDto, ReviewCardDto, SaveCardsDto } from './dto/cards.dto';

/** An id that is not a card's is a missing card, as in the library's routes. */
const cardId = new ParseUUIDPipe({
  exceptionFactory: () => new NotFoundException('That card does not exist.'),
});

/**
 * The signed-in person's flashcards (cards.service.ts): `GET /cards` every card and how many are due; `GET /cards/due` how many are due and when the next one is; `GET /cards/review` the cards due now with what each rating would do; `POST /cards` save cards (from a chat's `cards` artifact, with its chat); `PATCH /cards/:id` edit one; `DELETE /cards/:id` delete one; `POST /cards/:id/review` rate one 1 to 4.
 */
@Controller('cards')
export class CardsController {
  constructor(private readonly cards: CardsService) {}

  @Get()
  list(@CurrentUser('id') userId: string) {
    return this.cards.list(userId);
  }

  @Get('due')
  due(@CurrentUser('id') userId: string) {
    return this.cards.dueCount(userId);
  }

  @Get('review')
  round(@CurrentUser('id') userId: string) {
    return this.cards.round(userId);
  }

  @Post()
  save(@CurrentUser('id') userId: string, @Body() body: SaveCardsDto) {
    return this.cards.save(userId, body.cards, body.chat_id);
  }

  @Patch(':id')
  edit(
    @CurrentUser('id') userId: string,
    @Param('id', cardId) id: string,
    @Body() body: EditCardDto,
  ) {
    return this.cards.edit(userId, id, body);
  }

  @Delete(':id')
  remove(@CurrentUser('id') userId: string, @Param('id', cardId) id: string) {
    return this.cards.remove(userId, id);
  }

  @Post(':id/review')
  @HttpCode(200)
  review(
    @CurrentUser('id') userId: string,
    @Param('id', cardId) id: string,
    @Body() body: ReviewCardDto,
  ) {
    return this.cards.review(userId, id, body.rating);
  }
}
