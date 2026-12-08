/**
 * Learning mode's routes (learn.service.ts): where a chat's questions and problems stand, and answering one. Reading needs read access to the chat; answering needs write access, as sending a message does.
 *
 *   GET  /chats/:id/learn/questions                 -> QuestionState[]
 *   POST /chats/:id/learn/questions/:callId/answer  { choice?, response?, unsure?, confidence?, thinking? } -> { state, message }
 *   POST /chats/:id/learn/questions/:callId/hint    -> QuestionState, with the problem's next hint open
 *   POST /learn/paths                               { goal, provider?, model? } -> { project_id, path }
 *   POST /learn/knowledge/audit                     -> { judged, merged }: near-duplicate propositions judged and merged
 *   GET  /learn/knowledge                           -> the signed-in person's knowledge graph: propositions with their states, and the steps between them
 *
 * `message` is the learner's next message, once every question of the reply is answered; the browser sends it through the streamed chat with learning mode on.
 */
import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { assertChatAccess } from '../../common/access/chat-access';
import { PrismaService } from '../../prisma/prisma.service';
import { LearnService } from './learn.service';
import { LearnerModel } from './learner-model';
import { PathsService } from './paths.service';
import { AiChatService } from '../ai-chat.service';
import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class PlanPathDto {
  @IsString({ message: 'Say what you want to learn.' })
  @IsNotEmpty({ message: 'Say what you want to learn.' })
  @MaxLength(1_000, { message: 'Keep the goal under 1,000 characters.' })
  goal: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  provider?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  model?: string;
}

@Controller()
export class LearnController {
  constructor(
    private readonly learn: LearnService,
    private readonly paths: PathsService,
    private readonly chat: AiChatService,
    private readonly prisma: PrismaService,
  ) {}

  /** Plans a learning path to a goal on the person's model, as a project with a learning chat per step (paths.service.ts). */
  @Throttle({ default: { ttl: 60_000, limit: 5 } })
  @Post('learn/paths')
  planPath(@CurrentUser('id') userId: string, @Body() body: PlanPathDto) {
    return this.paths.plan(userId, body.goal, {
      provider: body.provider ?? null,
      model: body.model ?? null,
    });
  }

  /** Judges the person's near-duplicate propositions on their model and merges the ones that state the same claim. */
  @Throttle({ default: { ttl: 60_000, limit: 3 } })
  @Post('learn/knowledge/audit')
  async auditKnowledge(@CurrentUser('id') userId: string) {
    const route = await this.chat.route(userId, {});
    if (route.source === 'local') return { judged: 0, merged: 0 };
    return this.chat.auditKnowledge(userId, route);
  }

  /** The signed-in person's own knowledge graph from learning mode (learner-model.ts); nobody else's is ever readable. */
  @Get('learn/knowledge')
  knowledge(@CurrentUser('id') userId: string) {
    return new LearnerModel(this.prisma).graph(userId);
  }

  @Get('chats/:id/learn/questions')
  async questions(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) chatId: string,
  ) {
    await assertChatAccess(this.prisma, userId, chatId, 'read');
    return this.learn.questions(chatId);
  }

  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  @Post('chats/:id/learn/questions/:callId/answer')
  async answer(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) chatId: string,
    @Param('callId') callId: string,
    @Body() body: Record<string, unknown>,
  ) {
    await assertChatAccess(this.prisma, userId, chatId, 'write');
    return this.learn.answer(userId, chatId, callId.slice(0, 200), body);
  }

  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @Post('chats/:id/learn/questions/:callId/hint')
  async hint(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) chatId: string,
    @Param('callId') callId: string,
  ) {
    await assertChatAccess(this.prisma, userId, chatId, 'write');
    return this.learn.hint(chatId, callId.slice(0, 200));
  }
}
