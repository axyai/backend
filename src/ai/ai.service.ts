/**
 * The provider call behind the old `POST /ai/chat` route (OpenRouter through the Vercel `ai` SDK on the platform's key, a fixed list of models), and the base instructions both chat routes share. Goes with that route when the new frontend lands.
 */
import { BadRequestException, Injectable } from '@nestjs/common';
import { streamText } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';

export type AIProvider = 'openai' | 'anthropic';

export interface AIConfig {
  provider: AIProvider;
  apiKey: string;
  model?: string;
}

// Map client-facing model IDs to OpenRouter model IDs
const OPENROUTER_MODEL_MAP: Record<string, string> = {
  // OpenAI — current
  'gpt-5': 'openai/gpt-5',
  'gpt-5-mini': 'openai/gpt-5-mini',
  'gpt-5-nano': 'openai/gpt-5-nano',
  'gpt-5-pro': 'openai/gpt-5-pro',
  'gpt-5.1': 'openai/gpt-5.1',
  'gpt-5.2': 'openai/gpt-5.2',
  'gpt-5.2-pro': 'openai/gpt-5.2-pro',
  'gpt-5.3-codex': 'openai/gpt-5.3-codex',
  'gpt-5.4': 'openai/gpt-5.4',
  'gpt-5.4-mini': 'openai/gpt-5.4-mini',
  'gpt-5.4-nano': 'openai/gpt-5.4-nano',
  'gpt-5.4-pro': 'openai/gpt-5.4-pro',
  'gpt-4.1': 'openai/gpt-4.1',
  'gpt-4.1-mini': 'openai/gpt-4.1-mini',
  'gpt-4.1-nano': 'openai/gpt-4.1-nano',
  o1: 'openai/o1',
  o3: 'openai/o3',
  'o3-mini': 'openai/o3-mini',
  'o3-pro': 'openai/o3-pro',
  'o4-mini': 'openai/o4-mini',
  // OpenAI — legacy
  'gpt-4o': 'openai/gpt-4o',
  'gpt-4o-mini': 'openai/gpt-4o-mini',
  'gpt-4-turbo': 'openai/gpt-4-turbo',
  'gpt-4': 'openai/gpt-4',
  'gpt-3.5-turbo': 'openai/gpt-3.5-turbo',

  // Anthropic — current
  'claude-opus-4.6': 'anthropic/claude-opus-4.6',
  'claude-sonnet-4.6': 'anthropic/claude-sonnet-4.6',
  'claude-opus-4.5': 'anthropic/claude-opus-4.5',
  'claude-sonnet-4.5': 'anthropic/claude-sonnet-4.5',
  'claude-haiku-4.5': 'anthropic/claude-haiku-4.5',
  'claude-opus-4': 'anthropic/claude-opus-4',
  'claude-sonnet-4': 'anthropic/claude-sonnet-4',
  'claude-3.7-sonnet': 'anthropic/claude-3.7-sonnet',
  'claude-3.5-sonnet': 'anthropic/claude-3.5-sonnet',
  'claude-3.5-haiku': 'anthropic/claude-3.5-haiku',
  'claude-3-haiku': 'anthropic/claude-3-haiku',
  // Anthropic — legacy client IDs that map to latest
  'claude-sonnet-4-5-20250929': 'anthropic/claude-sonnet-4.5',
  'claude-3-5-sonnet-20240620': 'anthropic/claude-sonnet-4.5',
  'claude-3-5-sonnet-20241022': 'anthropic/claude-3.5-sonnet',
  'claude-sonnet-4-20250514': 'anthropic/claude-sonnet-4',
  'claude-3-opus-20240229': 'anthropic/claude-opus-4',
  'claude-3-haiku-20240307': 'anthropic/claude-3-haiku',
  'claude-3': 'anthropic/claude-sonnet-4.6',

  // Google Gemini
  'gemini-2.5-pro': 'google/gemini-2.5-pro',
  'gemini-2.5-flash': 'google/gemini-2.5-flash',
  'gemini-2.5-flash-lite': 'google/gemini-2.5-flash-lite',
  'gemini-2.0-flash': 'google/gemini-2.0-flash-001',
  'gemini-3-flash-preview': 'google/gemini-3-flash-preview',
  'gemini-3.1-pro-preview': 'google/gemini-3.1-pro-preview',

  // DeepSeek
  'deepseek-v3': 'deepseek/deepseek-chat',
  'deepseek-v3.1': 'deepseek/deepseek-chat-v3.1',
  'deepseek-v3.2': 'deepseek/deepseek-v3.2',
  'deepseek-r1': 'deepseek/deepseek-r1',

  // xAI Grok
  'grok-4': 'x-ai/grok-4',
  'grok-4-fast': 'x-ai/grok-4-fast',
  'grok-3': 'x-ai/grok-3',
  'grok-3-mini': 'x-ai/grok-3-mini',

  // Meta Llama
  'llama-4-maverick': 'meta-llama/llama-4-maverick',
  'llama-4-scout': 'meta-llama/llama-4-scout',
  'llama-3.3-70b-instruct': 'meta-llama/llama-3.3-70b-instruct',

  // Qwen
  'qwen3-235b-a22b': 'qwen/qwen3-235b-a22b',
  'qwen3-32b': 'qwen/qwen3-32b',
  'qwen3-30b-a3b': 'qwen/qwen3-30b-a3b',
  'qwq-32b': 'qwen/qwq-32b',

  // Mistral
  'mistral-large': 'mistralai/mistral-large',
  'mistral-medium-3.1': 'mistralai/mistral-medium-3.1',
  'mistral-small-4': 'mistralai/mistral-small-2603',
  'codestral-2508': 'mistralai/codestral-2508',
};

const DEFAULT_MODELS: Record<AIProvider, string> = {
  openai: 'openai/gpt-5',
  anthropic: 'anthropic/claude-sonnet-4.6',
};

/** Turns the model id a client asked for into the provider's id. Only ids in the map above are accepted, so a client cannot spend the platform's key on any model the provider sells; no id at all means the provider's default. */
export function resolveOpenRouterModel(
  provider: AIProvider,
  model?: string,
): string {
  if (!model) return DEFAULT_MODELS[provider] ?? DEFAULT_MODELS.openai;
  if (!Object.prototype.hasOwnProperty.call(OPENROUTER_MODEL_MAP, model)) {
    throw new BadRequestException(
      'That model is not available. Pick one from the model list.',
    );
  }
  return OPENROUTER_MODEL_MAP[model];
}

/** The assistant's instructions on both chat routes: how to write math so the frontend renders it. */
export const BASE_SYSTEM_PROMPT = `You are a helpful AI assistant. When responding:
- Format ALL mathematical expressions and equations using LaTeX syntax
- For inline math, wrap with single dollar signs: $x^2$, $\\alpha$, $H^3_{\\text{ab}}(G,M)$
- For display equations, wrap with double dollar signs: $$\\int_0^\\infty e^{-x} dx$$
- ALWAYS use dollar signs for math - NEVER leave LaTeX commands like \\text{}, \\to, subscripts, or superscripts unwrapped
- Example: Write "$\\text{tr}: H^3_{\\text{ab}}(G,M) \\to \\text{Quad}(G,M)$" NOT "\\text{tr}: H^3_{\\text{ab}}(G,M) \\to \\text{Quad}(G,M)"`;

@Injectable()
export class AIService {
  private openrouter = createOpenAI({
    baseURL: 'https://openrouter.ai/api/v1',
    apiKey: process.env.OPENROUTER_API_KEY || '',
  });

  private getModel(provider: AIProvider, model?: string) {
    // Use .chat() to force Chat Completions API (OpenRouter doesn't support Responses API)
    return this.openrouter.chat(resolveOpenRouterModel(provider, model));
  }

  async streamChat(
    messages: any[],
    config: AIConfig,
  ): Promise<ReturnType<typeof streamText>> {
    const aiModel = this.getModel(config.provider, config.model);

    // Extract system messages and convert to system parameter
    const systemMessages = messages.filter((m) => m.role === 'system');
    const conversationMessages = messages.filter((m) => m.role !== 'system');

    const systemContent = [
      BASE_SYSTEM_PROMPT,
      ...systemMessages.map((m) => m.content),
    ]
      .filter(Boolean)
      .join('\n\n');

    const result = await streamText({
      model: aiModel,
      system: systemContent,
      messages: conversationMessages,
    });

    return result;
  }
}
