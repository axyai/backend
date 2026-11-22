import {
  LEARNING_INSTRUCTIONS,
  LEARNING_INSTRUCTIONS_PLAIN,
} from './learning-instructions';
import { localAnswer } from './local-model';

describe('learning mode', () => {
  it('names the learning artifacts only where the artifact instructions go too, and stays short', () => {
    for (const kind of ['quiz', 'walkthrough', 'derivation', 'cards'])
      expect(LEARNING_INSTRUCTIONS).toContain(`\`${kind}\` block`);
    expect(LEARNING_INSTRUCTIONS_PLAIN).not.toContain('block');
    expect(LEARNING_INSTRUCTIONS.length).toBeLessThan(2_500);
  });

  it('has the local test model measure before teaching, with a quiz, and say no model was called', () => {
    const answer = localAnswer({
      question: 'Teach me why there are infinitely many primes.',
      historyCount: 0,
      pdfCount: 0,
      learn: true,
    });
    expect(answer).toContain('```quiz\n');
    expect(answer).toContain('Local test model: no model was called.');
    expect(
      localAnswer({ question: 'hello', historyCount: 0, pdfCount: 0 }),
    ).not.toContain('```quiz');
  });
});
