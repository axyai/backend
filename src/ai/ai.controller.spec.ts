import {
  BadRequestException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { PlanLimitException } from '../common/plan-limits.service';
import type { Response } from 'express';
import { AIController } from './ai.controller';
import { resolveOpenRouterModel, type AIService } from './ai.service';
import type { PDFService } from '../modules/pdf/pdf.service';
import { AIChatDto } from './dto/ai-chat.dto';
import {
  ids,
  pipeBody,
  pipeErrors,
  world,
} from '../common/access/fake-prisma.testing-spec';

describe('the model allow-list', () => {
  it('maps known ids and uses the default when none is given', () => {
    expect(resolveOpenRouterModel('openai', 'gpt-4o')).toBe('openai/gpt-4o');
    expect(resolveOpenRouterModel('anthropic')).toBe(
      'anthropic/claude-sonnet-4.6',
    );
  });

  it('refuses ids that are not in the map, including provider paths', () => {
    for (const model of [
      'openai/o1-pro',
      'anthropic/claude-3-opus',
      'unknown-model',
      'constructor',
      '__proto__',
    ]) {
      expect(() => resolveOpenRouterModel('openai', model)).toThrow(
        BadRequestException,
      );
    }
  });
});

describe('POST /ai/chat', () => {
  let controller: AIController;
  let streamChat: jest.Mock;
  let getPDFsForChat: jest.Mock;
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
  } as unknown as Response;

  beforeEach(() => {
    const w = world();
    streamChat = jest.fn();
    getPDFsForChat = jest.fn().mockResolvedValue([]);
    controller = new AIController(
      { streamChat } as unknown as AIService,
      { getPDFsForChat } as unknown as PDFService,
      w.prisma,
    );
  });

  it("answers 404 before reading another chat's PDFs or calling the model", async () => {
    await expect(
      controller.chat(
        ids.stranger,
        { messages: [{ role: 'user', content: 'hi' }], chatId: ids.chat },
        res,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(getPDFsForChat).not.toHaveBeenCalled();
    expect(streamChat).not.toHaveBeenCalled();
  });

  it('refuses an unknown model before calling the provider', async () => {
    await expect(
      controller.chat(
        ids.participant,
        {
          messages: [{ role: 'user', content: 'hi' }],
          model: 'openai/o1-pro',
        },
        res,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(streamChat).not.toHaveBeenCalled();
  });

  describe('spends Axya’s key only as the streamed chat’s platform path does', () => {
    const ask = async (
      userId: string,
      body: AIChatDto,
      setting: { enabled: boolean } | null,
      tier = 'free',
    ) => {
      const w = world();
      w.mocks.platformSetting.findUnique.mockResolvedValue(
        setting ? { value: setting } : null,
      );
      w.mocks.user.findUnique.mockResolvedValue({
        subscription_tier: tier,
        subscription_status: 'active',
      });
      w.mocks.planUsage.updateMany.mockResolvedValue({ count: 1 });
      const stream = jest.fn().mockResolvedValue({
        textStream: (async function* () {
          yield 'ok';
        })(),
      });
      const json = jest.fn();
      const status = jest.fn();
      const out = {
        status,
        json,
        setHeader: jest.fn(),
        write: jest.fn(),
        end: jest.fn(),
        headersSent: false,
      } as unknown as Response;
      status.mockReturnValue(out);
      const before = process.env.OPENROUTER_API_KEY;
      process.env.OPENROUTER_API_KEY = 'sk-or-test';
      let thrown: unknown = null;
      try {
        await new AIController(
          { streamChat: stream } as unknown as AIService,
          { getPDFsForChat } as unknown as PDFService,
          w.prisma,
        ).chat(userId, body, out);
      } catch (error) {
        thrown = error;
      } finally {
        if (before === undefined) delete process.env.OPENROUTER_API_KEY;
        else process.env.OPENROUTER_API_KEY = before;
      }
      return { stream, status, json, thrown, counted: w.mocks.planUsage };
    };
    const hi: AIChatDto = { messages: [{ role: 'user', content: 'hi' }] };

    it('answers nothing while Platform AI is off, the default, and counts nothing', async () => {
      for (const setting of [null, { enabled: false }]) {
        const off = await ask(ids.stranger, hi, setting);
        expect(off.stream).not.toHaveBeenCalled();
        expect(off.status).toHaveBeenCalledWith(402);
        expect(off.json).toHaveBeenCalledWith(
          expect.objectContaining({ code: 'no_key' }),
        );
        expect(off.counted.updateMany).not.toHaveBeenCalled();
      }
      const on = await ask(ids.stranger, hi, { enabled: true });
      expect(on.stream).toHaveBeenCalledTimes(1);
    });

    it('keeps models other than the default for plans with premium models', async () => {
      const body: AIChatDto = { ...hi, model: 'gpt-5.4-pro' };
      const free = await ask(ids.stranger, body, { enabled: true });
      expect(free.stream).not.toHaveBeenCalled();
      expect(free.thrown).toBeInstanceOf(PlanLimitException);
      const max = await ask(ids.stranger, body, { enabled: true }, 'max');
      expect(max.stream).toHaveBeenCalledTimes(1);
    });

    it('refuses a conversation larger than any model reads at once', async () => {
      const long = await ask(
        ids.stranger,
        {
          messages: Array.from({ length: 5 }, () => ({
            role: 'user' as const,
            content: 'x'.repeat(100_000),
          })),
        },
        { enabled: true },
      );
      expect(long.stream).not.toHaveBeenCalled();
      expect(long.thrown).toBeInstanceOf(PayloadTooLargeException);
    });
  });

  it('drops a client key and requires at least one message', async () => {
    const dto = await pipeBody(AIChatDto, {
      messages: [{ role: 'user', content: 'hi' }],
      apiKey: 'sk-client',
    });
    expect(dto).not.toHaveProperty('apiKey');
    expect(await pipeErrors(AIChatDto, { messages: [] })).toContain(
      'Send at least one message.',
    );
  });
});
