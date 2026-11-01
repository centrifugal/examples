import { MockLanguageModelV4 } from 'ai/test';

/**
 * A model which streams a long answer word by word, at a steady pace – a
 * stand-in for a real provider so the demo and tests run without API keys.
 * Records whether the provider call was aborted.
 */
export function createMockModel(opts: { words?: number; delayMs?: number } = {}) {
  const words = opts.words ?? 200;
  const delayMs = opts.delayMs ?? 15;
  const stats = { calls: 0, aborted: 0, completed: 0 };
  const model = new MockLanguageModelV4({
    doStream: async ({ abortSignal, prompt }) => {
      stats.calls++;
      const question = lastUserText(prompt);
      let i = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stream = new ReadableStream({
        start(c) {
          c.enqueue({ type: 'stream-start', warnings: [] });
          c.enqueue({ type: 'text-start', id: 't1' });
          const tick = () => {
            if (abortSignal?.aborted) return;
            if (i < words) {
              c.enqueue({ type: 'text-delta', id: 't1', delta: word(i, question) });
              i++;
              timer = setTimeout(tick, delayMs);
              return;
            }
            c.enqueue({ type: 'text-end', id: 't1' });
            c.enqueue({
              type: 'finish',
              finishReason: { unified: 'stop', raw: undefined },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: words, text: words, reasoning: 0 },
              },
            });
            stats.completed++;
            c.close();
          };
          abortSignal?.addEventListener('abort', () => {
            clearTimeout(timer);
            stats.aborted++;
            c.error(abortSignal.reason ?? new DOMException('aborted', 'AbortError'));
          });
          tick();
        },
      });
      return { stream: stream as any };
    },
  });
  return { model, stats, expectedText: (question: string) => Array.from({ length: words }, (_, i) => word(i, question)).join('') };
}

const vocabulary = 'centrifugo streams every token to every tab and device so nothing is lost when a page reloads'.split(' ');

function word(i: number, question: string): string {
  if (i === 0) return `Answer to "${question}":`;
  return ` ${vocabulary[i % vocabulary.length]}${i % 17 === 0 ? '.' : ''}`;
}

function lastUserText(prompt: any[]): string {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const m = prompt[i];
    if (m.role === 'user') return m.content.map((p: any) => p.text ?? '').join('');
  }
  return '';
}
