import { Module } from '@nestjs/common';
import { CardsController } from './cards.controller';
import { CardsService } from './cards.service';

/** Flashcards, scheduled by FSRS-6 (cards.service.ts). */
@Module({
  controllers: [CardsController],
  providers: [CardsService],
})
export class CardsModule {}
