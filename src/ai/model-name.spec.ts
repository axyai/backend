import { modelName } from './model-name';

describe('model names', () => {
  it.each([
    ['claude-opus-5-5', 'Claude Opus 5.5'],
    ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
    ['claude-haiku-5-5', 'Claude Haiku 5.5'],
    ['claude-opus-4-1-20250805', 'Claude Opus 4.1'],
    ['claude-sonnet-4-5-20250929', 'Claude Sonnet 4.5'],
    ['gpt-4o-mini', 'GPT-4o Mini'],
    ['gpt-6-luna', 'GPT-6 Luna'],
    ['o3-mini', 'o3 Mini'],
    ['gemini-2.0-flash-001', 'Gemini 2.0 Flash'],
    ['gemini-2.5-pro', 'Gemini 2.5 Pro'],
    ['llama-3.3-70b-versatile', 'Llama 3.3 70B Versatile'],
    ['mistral-large-latest', 'Mistral Large'],
    ['deepseek-chat', 'DeepSeek Chat'],
    ['anthropic/claude-sonnet-5.5', 'Claude Sonnet 5.5'],
  ])('%s reads %s', (id, name) => {
    expect(modelName(id)).toBe(name);
  });

  it('keeps a name that is already a name, and nothing stays nothing', () => {
    expect(modelName('Claude Opus 5.5')).toBe('Claude Opus 5.5');
    expect(modelName('My Local Model')).toBe('My Local Model');
    expect(modelName('')).toBe('');
    expect(modelName(null)).toBe('');
    expect(modelName(undefined)).toBe('');
  });
});
