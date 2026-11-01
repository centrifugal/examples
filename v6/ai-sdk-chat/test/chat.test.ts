import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createMockModel } from '../example/mock-model.js';
import { lastAssistantText, openTab, startBackend, startCentrifugo, waitFor } from './harness.js';

const ns = (name: string, historySize: number) => ({
  name,
  history_size: historySize,
  history_ttl: '10m',
  force_recovery: true,
});

let centrifugo: Awaited<ReturnType<typeof startCentrifugo>>;
let backend: Awaited<ReturnType<typeof startBackend>>;
const mock = createMockModel({ words: 200, delayMs: 10 });

before(async () => {
  centrifugo = await startCentrifugo([ns('chat', 1000), ns('tiny', 5)]);
  backend = await startBackend({ centrifugoUrl: centrifugo.url, model: mock.model, batchMs: 20, checkpointMs: 100 });
});

after(async () => {
  await backend.close();
  await centrifugo.stop();
});

const chatIds = (() => {
  let i = 0;
  return () => `c${Date.now()}x${i++}`;
})();

describe('chat over Centrifugo', () => {
  test('sends a message and streams the answer', async () => {
    const tab = await openTab(centrifugo.url, backend.url, chatIds());
    await tab.chat.sendMessage({ text: 'hello' });
    await waitFor(() => tab.chat.status === 'ready');
    assert.equal(tab.chat.messages.length, 2);
    assert.equal(lastAssistantText(tab.chat), mock.expectedText('hello'));
    tab.close();
  });

  test('a second tab sees the question and the answer live', async () => {
    const id = chatIds();
    const a = await openTab(centrifugo.url, backend.url, id);
    const b = await openTab(centrifugo.url, backend.url, id);
    const sent = a.chat.sendMessage({ text: 'two tabs' });
    await waitFor(() => b.chat.status === 'streaming', 5000, 'b streaming');
    assert.equal(b.chat.messages[0].role, 'user');
    await sent;
    await waitFor(() => b.chat.status === 'ready' && lastAssistantText(b.chat) === mock.expectedText('two tabs'), 10000, 'b done');
    assert.deepEqual(
      b.chat.messages.map((m) => m.id),
      a.chat.messages.map((m) => m.id),
    );
    a.close();
    b.close();
  });

  test('reloading mid-answer continues the same answer', async () => {
    const id = chatIds();
    const a = await openTab(centrifugo.url, backend.url, id);
    void a.chat.sendMessage({ text: 'reload' });
    await waitFor(() => lastAssistantText(a.chat).length > 100, 5000, 'some text');
    a.close(); // the tab is gone mid-answer
    const reloaded = await openTab(centrifugo.url, backend.url, id);
    assert.equal(reloaded.session.activeRunId !== undefined, true, 'answer still in flight');
    await waitFor(() => reloaded.chat.status === 'ready' && lastAssistantText(reloaded.chat) === mock.expectedText('reload'), 10000, 'resumed');
    assert.equal(reloaded.chat.messages.length, 2);
    reloaded.close();
  });

  test('a late join catches up from the checkpoint, beyond what history holds', async () => {
    // History keeps 5 publications: an answer is ~100 of them.
    const tiny = await startBackend({ centrifugoUrl: centrifugo.url, model: mock.model, namespace: 'tiny', batchMs: 20, checkpointMs: 50 });
    try {
      const id = chatIds();
      const writer = await openTab(centrifugo.url, tiny.url, id, { namespace: 'tiny' });
      void writer.chat.sendMessage({ text: 'late' });
      await waitFor(() => lastAssistantText(writer.chat).length > 400, 5000, 'half answer');
      const late = await openTab(centrifugo.url, tiny.url, id, { namespace: 'tiny' });
      await waitFor(() => late.chat.status === 'ready' && lastAssistantText(late.chat) === mock.expectedText('late'), 10000, 'late join done');
      writer.close();
      late.close();
    } finally {
      await tiny.close();
    }
  });

  test('a stale checkpoint and a long disconnect still converge to the full answer', async () => {
    // Checkpoints lag ~4x more publications than history holds, so a client
    // regularly finds gaps neither history nor the checkpoint fills at once.
    const lagging = await startBackend({ centrifugoUrl: centrifugo.url, model: mock.model, namespace: 'tiny', batchMs: 20, checkpointMs: 400 });
    try {
      const id = chatIds();
      const writer = await openTab(centrifugo.url, lagging.url, id, { namespace: 'tiny' });
      void writer.chat.sendMessage({ text: 'lagging' });
      await waitFor(() => lastAssistantText(writer.chat).length > 300, 5000, 'some text');
      const late = await openTab(centrifugo.url, lagging.url, id, { namespace: 'tiny' });
      writer.centrifuge.disconnect();
      await new Promise((r) => setTimeout(r, 500)); // misses ~20 publications, history keeps 5
      writer.centrifuge.connect();
      const full = mock.expectedText('lagging');
      await waitFor(() => writer.chat.status === 'ready' && lastAssistantText(writer.chat) === full, 15000, 'writer converged');
      await waitFor(() => late.chat.status === 'ready' && lastAssistantText(late.chat) === full, 15000, 'late converged');
      // Two tab opens, plus reloads by the SDK when recovery was impossible.
      assert.ok(lagging.stats.snapshots > 2, `expected getState reloads, got ${lagging.stats.snapshots} snapshots`);
      writer.close();
      late.close();
    } finally {
      await lagging.close();
    }
  });

  test('stop on one device cancels generation for everyone', async () => {
    const id = chatIds();
    const a = await openTab(centrifugo.url, backend.url, id);
    const b = await openTab(centrifugo.url, backend.url, id);
    const abortedBefore = mock.stats.aborted;
    void a.chat.sendMessage({ text: 'stop me' });
    await waitFor(() => lastAssistantText(b.chat).length > 50, 5000, 'b has text');
    await b.session.cancel();
    await waitFor(() => a.chat.status === 'ready' && b.chat.status === 'ready', 5000, 'both stopped');
    await waitFor(() => mock.stats.aborted === abortedBefore + 1, 5000, 'model call aborted');
    const text = lastAssistantText(a.chat);
    assert.ok(text.length < mock.expectedText('stop me').length, 'answer was cut');
    // The partial answer is stored, and both tabs agree on it.
    await waitFor(() => lastAssistantText(b.chat) === text, 2000, 'same text');
    const reloaded = await openTab(centrifugo.url, backend.url, id);
    assert.equal(lastAssistantText(reloaded.chat), text);
    a.close();
    b.close();
    reloaded.close();
  });

  test('regenerate replaces the answer in every tab', async () => {
    const id = chatIds();
    const a = await openTab(centrifugo.url, backend.url, id);
    const b = await openTab(centrifugo.url, backend.url, id);
    await a.chat.sendMessage({ text: 'again' });
    await waitFor(() => b.chat.status === 'ready' && b.chat.messages.length === 2, 10000, 'first answer in b');
    const firstId = b.chat.messages[1].id;
    await a.chat.regenerate();
    await waitFor(
      () => b.chat.status === 'ready' && b.chat.messages.length === 2 && b.chat.messages[1].id !== firstId && lastAssistantText(b.chat) === mock.expectedText('again'),
      10000,
      'regenerated in b',
    );
    assert.deepEqual(
      b.chat.messages.map((m) => m.id),
      a.chat.messages.map((m) => m.id),
    );
    const reloaded = await openTab(centrifugo.url, backend.url, id);
    assert.deepEqual(
      reloaded.chat.messages.map((m) => m.id),
      a.chat.messages.map((m) => m.id),
    );
    a.close();
    b.close();
    reloaded.close();
  });

  test('a dropped connection recovers missed chunks', async () => {
    const tab = await openTab(centrifugo.url, backend.url, chatIds());
    const done = tab.chat.sendMessage({ text: 'flaky' });
    await waitFor(() => lastAssistantText(tab.chat).length > 100, 5000, 'some text');
    tab.centrifuge.disconnect();
    await new Promise((r) => setTimeout(r, 300)); // the answer keeps being generated meanwhile
    tab.centrifuge.connect();
    await done;
    await waitFor(() => tab.chat.status === 'ready', 10000, 'done');
    assert.equal(lastAssistantText(tab.chat), mock.expectedText('flaky'));
    tab.close();
  });
});

