// Load check: N concurrent chats, each answered while two tabs watch it.
// Usage: node --import tsx test/load.ts [chats] [tabsPerConnection]
import { Centrifuge } from 'centrifuge';
import WebSocket from 'ws';
import { createMockModel } from '../example/mock-model.js';
import { httpChatBackend } from '../example/backend.js';
import { lastAssistantText, openTab, startBackend, startCentrifugo, waitFor } from './harness.js';

const chats = Number(process.argv[2] ?? 200);
const perConn = Number(process.argv[3] ?? 20);
const words = 200;

const centrifugo = await startCentrifugo([
  { name: 'chat', history_size: 1000, history_ttl: '10m', force_recovery: true },
]);
const mock = createMockModel({ words, delayMs: 10 });
const apiBatchMs = Number(process.argv[4] ?? 0) || undefined;
const backend = await startBackend({ centrifugoUrl: centrifugo.url, model: mock.model, batchMs: 40, apiBatchMs });
const http = httpChatBackend(backend.url);

// Each chat's two tabs use connections from different pools: one connection
// can't subscribe to the same channel twice.
const pools = new Map<string, Centrifuge>();
const conns: Centrifuge[] = [];
const conn = (pool: number, i: number) => {
  const k = `${pool}:${Math.floor(i / perConn)}`;
  if (!pools.has(k)) {
    const c = new Centrifuge(centrifugo.url.replace(/^http/, 'ws') + '/connection/websocket', {
      websocket: WebSocket as any,
      getToken: http.getConnectionToken,
    });
    c.connect();
    pools.set(k, c);
    conns.push(c);
  }
  return pools.get(k)!;
};

const ids = Array.from({ length: chats }, (_, i) => `load${Date.now()}x${i}`);
const t0 = Date.now();
const tabs = await Promise.all(
  ids.flatMap((id, i) => [openTab(centrifugo.url, backend.url, id, { centrifuge: conn(0, i) }), openTab(centrifugo.url, backend.url, id, { centrifuge: conn(1, i) })]),
);
const opened = Date.now();
const rss0 = process.memoryUsage().rss;
await Promise.all(ids.map((id, i) => tabs[2 * i].chat.sendMessage({ text: `q${i}` })));
await waitFor(() => tabs.every((t) => t.chat.status === 'ready'), 120000, 'all answers');
const done = Date.now();

let wrong = 0;
tabs.forEach((t, j) => {
  if (lastAssistantText(t.chat) !== mock.expectedText(`q${Math.floor(j / 2)}`)) wrong++;
});
console.log(
  JSON.stringify({
    chats,
    apiBatchMs: apiBatchMs ?? 0,
    tabs: tabs.length,
    connections: conns.length,
    openMs: opened - t0,
    answerMs: done - opened,
    singleAnswerMs: words * 10,
    wrongAnswers: wrong,
    modelCalls: mock.stats.calls,
    nodeRssMb: Math.round(Math.max(rss0, process.memoryUsage().rss) / 1e6),
  }),
);
for (const t of tabs) t.close();
for (const c of conns) c.disconnect();
await backend.close();
await centrifugo.stop();
process.exit(wrong ? 1 : 0);
