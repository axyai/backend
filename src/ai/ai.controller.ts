/**
 * The old chat route, kept exactly as the old frontend uses it; see the note on the class.
 */
import {
  Controller,
  Post,
  Body,
  Res,
  Logger,
  Optional,
  HttpException,
  HttpStatus,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Throttle } from '@nestjs/throttler';
import { Response } from 'express';
import { AIService, resolveOpenRouterModel } from './ai.service';
import { AIChatDto } from './dto/ai-chat.dto';
import { PDFService } from '../modules/pdf/pdf.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { assertChatAccess } from '../common/access/chat-access';
import { buildPdfContext, pdfContextMessages } from './pdf-context';
import {
  PlanLimitException,
  PlanLimitsService,
} from '../common/plan-limits.service';
import { PlatformAiService } from './platform-ai.service';
import { CHAT_PER_HOUR, CHAT_PER_MINUTE } from './ai-limits';

/** The most text one request may carry, all its messages together: about what the largest models read at once. The browser sends the whole conversation here, so without a bound one counted message could be made to cost hundreds of ordinary ones. */
export const MAX_CONVERSATION_CHARS = 400_000;

const textLength = (content: unknown): number =>
  typeof content === 'string'
    ? content.length
    : Array.isArray(content)
      ? content.reduce(
          (total: number, block: unknown) =>
            total + JSON.stringify(block ?? '').length,
          0,
        )
      : 0;

/**
 * The old chat route, `POST /ai/chat`: the browser sends the whole conversation, the reply streams back as plain text on the platform's OpenRouter key, nothing is stored, and the browser then stores the reply itself. It stays exactly as it was while the old frontend calls it, and goes when the new frontend lands; the new frontend uses `POST /chats/:id/messages/stream` (ai-chat.controller.ts), where the server stores both messages.
 */
@Controller('ai')
export class AIController {
  private readonly logger = new Logger(AIController.name);

  constructor(
    private readonly aiService: AIService,
    private readonly pdfService: PDFService,
    private readonly prisma: PrismaService,
    @Optional() plans?: PlanLimitsService,
    @Optional() platform?: PlatformAiService,
  ) {
    this.plans = plans ?? new PlanLimitsService(prisma);
    this.platform =
      platform ?? new PlatformAiService(prisma, new ConfigService());
  }

  /** The plan's monthly messages: this route answers on Axya's key, so each question counts. */
  private readonly plans: PlanLimitsService;
  /** The operators' Platform AI switch: this route spends Axya's key, so it answers only while the switch is on, as the streamed chat's platform path does (ai-access.ts). */
  private readonly platform: PlatformAiService;

  /** Streams a reply on the platform's key, so it has a tight rate limit, accepts only known models, and reads a chat's PDFs only for someone in that chat. */
  @Throttle({ default: { ttl: 60_000, limit: 20 } })
  @Post('chat')
  async chat(
    @CurrentUser('id') userId: string,
    @Body() chatDto: AIChatDto,
    @Res() res: Response,
  ) {
    const { messages, provider = 'openai' } = chatDto;
    let { model } = chatDto;

    // Temp: Override deprecated model from client
    if (provider === 'anthropic') {
      const deprecatedModels: Record<string, string> = {
        'claude-3-5-sonnet-20240620': 'claude-sonnet-4-5-20250929',
        'claude-3-5-sonnet-20241022': 'claude-sonnet-4-5-20250929',
        'claude-sonnet-4-20250514': 'claude-sonnet-4-5-20250929',
      };
      if (model && deprecatedModels[model]) {
        model = deprecatedModels[model];
      }
    }

    // Every check runs before the stream starts, so a refusal is a plain 400, 402, 404, 413, or 429 rather than a broken stream.
    const resolved = resolveOpenRouterModel(provider, model);
    if (chatDto.chatId) {
      await assertChatAccess(this.prisma, userId, chatDto.chatId, 'read');
    }
    // Axya's key is spent only while the operators have turned Platform AI on; off (the default), the assistant works with a person's own key, which this route never uses.
    if (!(await this.platform.state()).enabled)
      return res.status(402).json({
        message: 'Add your own API key in AI settings to use the assistant.',
        code: 'no_key',
        upgrade: false,
      });
    // Any model but the provider's default is a premium model here, for the plans that include them.
    if (resolved !== resolveOpenRouterModel(provider))
      await this.plans.assertEntitled(userId, 'premium_models', {
        action: 'Upgrade to use them, or choose the standard model.',
      });
    if (
      messages.reduce(
        (total, message) => total + textLength(message.content),
        0,
      ) > MAX_CONVERSATION_CHARS
    )
      throw new PayloadTooLargeException(
        'This conversation is too long to send at once. Start a new chat, or send fewer messages.',
      );
    // The same per-person limits as the streamed chat, so this route is not a way round them.
    for (const limit of [CHAT_PER_MINUTE, CHAT_PER_HOUR]) {
      const taken = limit.take(userId);
      if (!taken.ok)
        throw new HttpException(
          {
            message: `You have sent a lot of messages. Wait ${taken.retryAfter} seconds, then try again.`,
            code: 'rate_limited',
            retry_after: taken.retryAfter,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
    }

    try {
      // Single OpenRouter API key for all providers
      const apiKey = process.env.OPENROUTER_API_KEY;

      if (!apiKey) {
        return res.status(503).json({
          message:
            'The AI service is not set up on this server yet. Try again later.',
        });
      }

      // With a chat, the text of its papers goes in front of the conversation, built the same way the streamed chat builds it.
      let finalMessages: Array<{ role: string; content: any }> = messages;
      if (chatDto.chatId) {
        try {
          const userMessages = messages.filter((m) => m.role === 'user');
          const lastUserQuery =
            userMessages[userMessages.length - 1]?.content || '';
          if (lastUserQuery) {
            const pdfContext = await buildPdfContext(
              this.pdfService,
              chatDto.chatId,
              this.logger,
            );
            if (pdfContext) {
              finalMessages = [...pdfContextMessages(pdfContext), ...messages];
            }
          }
        } catch (e) {
          this.logger.error(
            `PDF context injection failed: ${(e as Error)?.message || String(e)}`,
          );
        }
      }

      const sanitizedMessages = finalMessages
        .map((message, index) => {
          if (typeof message?.content === 'string') {
            const trimmed = message.content.replace(/\r\n/g, '\n').trim();
            if (trimmed.length === 0) {
              this.logger.warn(
                `Dropping empty string message at index ${index} (role: ${message.role}) before calling provider.`,
              );
              return null;
            }
            return {
              ...message,
              content: trimmed,
            };
          }

          if (Array.isArray((message as any)?.content)) {
            const sanitizedBlocks = (message as any).content
              .map((block: any, blockIndex: number) => {
                if (block?.type === 'text' && typeof block.text === 'string') {
                  const trimmedText = block.text.trim();
                  if (trimmedText.length === 0) {
                    this.logger.warn(
                      `Dropping empty text block at message index ${index}, block ${blockIndex}.`,
                    );
                    return null;
                  }
                  return { ...block, text: trimmedText };
                }
                return block;
              })
              .filter(Boolean);

            if (sanitizedBlocks.length === 0) {
              this.logger.warn(
                `Dropping message with no content blocks after sanitization at index ${index} (role: ${message.role}).`,
              );
              return null;
            }

            return {
              ...message,
              content: sanitizedBlocks,
            };
          }

          return message;
        })
        .filter((message): message is { role: string; content: any } =>
          Boolean(message),
        );

      // Merge consecutive messages with same role (required by Anthropic API)
      // BUT: Keep system messages separate, only merge user/assistant
      const mergedMessages: Array<{ role: string; content: any }> = [];
      for (const message of sanitizedMessages) {
        const lastMessage = mergedMessages[mergedMessages.length - 1];

        // Only merge user/assistant messages, not system
        if (
          lastMessage &&
          lastMessage.role === message.role &&
          message.role !== 'system'
        ) {
          // Merge with previous message
          if (
            typeof lastMessage.content === 'string' &&
            typeof message.content === 'string'
          ) {
            lastMessage.content = `${lastMessage.content}\n\n---\n\n${message.content}`;
            this.logger.debug(`Merged consecutive ${message.role} messages`);
          } else {
            // For complex content, just append
            mergedMessages.push(message);
          }
        } else {
          mergedMessages.push(message);
        }
      }

      if (mergedMessages.length === 0) {
        this.logger.error(
          'All messages were empty after sanitization. Aborting request to AI provider.',
        );
        return res.status(400).json({
          message:
            'Unable to generate response: no non-empty messages available.',
        });
      }

      if (mergedMessages.length !== finalMessages.length) {
        this.logger.warn(
          `Sanitized and merged message list. Original: ${finalMessages.length}, Final: ${mergedMessages.length}.`,
        );
      }

      this.logger.log(
        `Calling the AI service: provider ${provider}, model ${model || 'default'}, ${mergedMessages.length} messages`,
      );

      // Counted just before the model is called: a refusal above this line is not a message.
      await this.plans.takeMessage(userId, 'platform');

      const result = await this.aiService.streamChat(mergedMessages, {
        provider,
        apiKey,
        model,
      });

      this.logger.log(`✅ AI service returned result`);
      this.logger.debug(
        `Result object keys: ${Object.keys(result).join(', ')}`,
      );

      // Check if there are tool calls
      const steps = (result as any)._steps || [];
      this.logger.debug(`Steps in result: ${steps.length}`);
      if (steps.length > 0) {
        this.logger.log(
          `Tool calls detected: ${JSON.stringify(
            steps.map((s: any) => ({
              type: s.stepType,
              toolName: s.toolName,
              toolCallId: s.toolCallId,
            })),
            null,
            2,
          )}`,
        );
      }

      // Set headers for streaming
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Transfer-Encoding', 'chunked');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      this.logger.log(`📡 Starting stream to client...`);

      // Stream the response - prefer full stream when available (text + tool calls)
      try {
        let chunkCount = 0;
        let fullResponse = '';

        const stream: AsyncIterable<any> | undefined =
          (result as any).fullStream ??
          (result as any).baseStream ??
          (result as any).textStream;

        if (!stream) {
          this.logger.error(
            'No stream available on AI result object. Keys:',
            Object.keys(result),
          );
          throw new Error('AI result did not provide a stream');
        }

        for await (const chunk of stream) {
          chunkCount++;

          if (chunk?.type === 'text-delta' || typeof chunk === 'string') {
            const textChunk = typeof chunk === 'string' ? chunk : chunk.text;
            if (typeof textChunk !== 'string') {
              this.logger.warn('Received a text chunk without text.');
              continue;
            }
            fullResponse += textChunk;
            res.write(textChunk);
          } else if (chunk?.type === 'tool-call') {
            this.logger.debug(`Tool call: ${chunk.toolName}`);
          } else if (chunk?.type === 'tool-result') {
            this.logger.debug('Tool result received');
          } else {
            this.logger.debug(`📦 Other chunk type: ${chunk.type}`);
          }
        }

        this.logger.log(`✅ Stream completed. Total chunks: ${chunkCount}`);
        this.logger.log(
          `📄 Full LLM Response length: ${fullResponse.length} chars`,
        );
        if (fullResponse.length === 0) {
          this.logger.error(
            `⚠️ WARNING: Empty text response from AI model! It may have only returned tool calls.`,
          );
        }
      } catch (streamError: any) {
        this.logger.error(
          `Stream reading error: ${streamError.message}`,
          streamError.stack,
        );
        throw streamError;
      }

      res.end();
      this.logger.log(`🎉 Response sent to client successfully`);
    } catch (error: any) {
      if (error instanceof PlanLimitException)
        return res.status(402).json(error.body);
      this.logger.error(`AI Chat Error: ${error.message}`, error.stack);
      if (res.headersSent) {
        res.end();
        return;
      }
      return res.status(502).json({
        message: 'The AI service did not answer. Try again in a moment.',
      });
    }
  }
}
