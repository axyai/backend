/**
 * `GET /ai/fusion`: whether the signed-in person can use Fusion, why not (the plan, or fewer than two providers with a working key), the models they can fuse, the lineup it starts with, and how many model calls one question makes. Asking with Fusion is the streamed chat route itself, with a `fusion` field in its body (ai-chat.controller.ts).
 */
import { Controller, Get } from '@nestjs/common';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { FusionService } from './fusion.service';

@Controller('ai')
export class FusionController {
  constructor(private readonly fusion: FusionService) {}

  @Get('fusion')
  options(@CurrentUser('id') userId: string) {
    return this.fusion.options(userId);
  }
}
