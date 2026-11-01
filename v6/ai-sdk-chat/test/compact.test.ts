import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { compactChunks } from '../src/protocol.js';

async function build(chunks: UIMessageChunk[]): Promise<UIMessage | undefined> {
  const stream = new ReadableStream<UIMessageChunk>({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
  let last: UIMessage | undefined;
  for await (const m of readUIMessageStream({ stream })) last = m;
  return last;
}

const deltas = (type: 'text-delta' | 'reasoning-delta', id: string, text: string): UIMessageChunk[] =>
  text.split(/(?<= )/).map((delta) => ({ type, id, delta }) as UIMessageChunk);

test('compacted chunks build the same message', async () => {
  const chunks: UIMessageChunk[] = [
    { type: 'start', messageId: 'm1' },
    { type: 'start-step' },
    { type: 'reasoning-start', id: 'r1' },
    ...deltas('reasoning-delta', 'r1', 'let me think about it '),
    { type: 'reasoning-end', id: 'r1' },
    { type: 'text-start', id: 't1' },
    { type: 'tool-input-start', toolCallId: 'c1', toolName: 'weather' },
    // Text and tool input interleave.
    ...deltas('text-delta', 't1', 'checking the weather '),
    { type: 'tool-input-delta', toolCallId: 'c1', inputTextDelta: '{"city":' },
    ...deltas('text-delta', 't1', 'for you '),
    { type: 'tool-input-delta', toolCallId: 'c1', inputTextDelta: '"Paris"}' },
    { type: 'tool-input-available', toolCallId: 'c1', toolName: 'weather', input: { city: 'Paris' } },
    { type: 'tool-output-available', toolCallId: 'c1', output: { temp: 21 } },
    { type: 'text-end', id: 't1' },
    { type: 'finish-step' },
    { type: 'start-step' },
    { type: 'text-start', id: 't2' },
    ...deltas('text-delta', 't2', 'it is 21 degrees in Paris'),
    { type: 'text-end', id: 't2' },
    { type: 'finish-step' },
    { type: 'finish' },
  ];
  const compacted = compactChunks(chunks);
  // Four parts with deltas: one chunk of deltas each remains.
  assert.equal(compacted.filter((c) => c.type.endsWith('-delta')).length, 4);
  assert.deepEqual(await build(compacted), await build(chunks));
});

test('compacting a prefix, then appending the rest, equals the whole', async () => {
  const chunks: UIMessageChunk[] = [
    { type: 'start', messageId: 'm2' },
    { type: 'text-start', id: 't1' },
    ...deltas('text-delta', 't1', 'one two three four five six seven'),
    { type: 'text-end', id: 't1' },
    { type: 'finish' },
  ];
  for (let cut = 0; cut <= chunks.length; cut++) {
    // What a checkpoint holds, then what the channel delivers after it.
    const resumed = compactChunks(chunks.slice(0, cut)).concat(chunks.slice(cut));
    assert.deepEqual(await build(resumed), await build(chunks), `cut at ${cut}`);
  }
});
