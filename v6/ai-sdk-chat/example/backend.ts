import http from 'node:http';
import { convertToModelMessages, streamText, toUIMessageStream, type LanguageModel, type UIMessage } from 'ai';
import {
  CancelListener,
  CentrifugoApi,
  publishRun,
  publishRunStart,
  signToken,
  type ChatEvent,
  type ChatSnapshot,
  type RunCheckpoint,
  type RunTrigger,
} from '../src/server.js';

interface ActiveRun {
  runId: string;
  checkpoint?: RunCheckpoint;
  /** Resolves once run-start is published and the first checkpoint stored. */
  started: Promise<void>;
  markStarted: () => void;
}

/** Chats kept in memory: a real app keeps messages in its database. */
export class MemoryStore {
  private chats = new Map<string, { messages: UIMessage[]; active?: ActiveRun; finished: string[] }>();

  chat(id: string) {
    let c = this.chats.get(id);
    if (!c) this.chats.set(id, (c = { messages: [], finished: [] }));
    return c;
  }
}

export interface BackendOptions {
  centrifugoUrl: string;
  apiKey: string;
  tokenSecret: string;
  model: LanguageModel;
  store?: MemoryStore;
  namespace?: string;
  batchMs?: number;
  checkpointMs?: number;
  /** Send publishes of all runs together, see CentrifugoApi. */
  apiBatchMs?: number;
}

export function createBackend(opts: BackendOptions) {
  const store = opts.store ?? new MemoryStore();
  const api = new CentrifugoApi(opts.centrifugoUrl, opts.apiKey, { batchMs: opts.apiBatchMs });
  const ns = opts.namespace ?? 'chat';
  const channelOf = (chatId: string) => `${ns}:${chatId}`;
  const cancels = new CancelListener({
    wsUrl: opts.centrifugoUrl.replace(/^http/, 'ws') + '/connection/websocket',
    tokenSecret: opts.tokenSecret,
  });
  const running = new Set<Promise<unknown>>();
  const stats = { snapshots: 0, runs: 0 };

  async function snapshot(chatId: string): Promise<ChatSnapshot> {
    stats.snapshots++;
    // Read the channel position before the chat: what happens in between
    // is replayed to the client, and ignored if already in the snapshot.
    const position = await api.position(channelOf(chatId));
    const c = store.chat(chatId);
    // A run whose run-start may be published but not yet checkpointed: wait,
    // or the client could subscribe past its start.
    if (c.active && !c.active.checkpoint) await c.active.started;
    return {
      messages: structuredClone(c.messages),
      position,
      activeRun: c.active?.checkpoint && structuredClone(c.active.checkpoint),
      finishedRunIds: c.finished.slice(-50),
    };
  }

  function startRun(chatId: string, run: { runId: string; trigger: RunTrigger; message?: UIMessage; messageId?: string }) {
    const c = store.chat(chatId);
    if (c.active) throw new HttpError(409, 'a response is being generated');
    let markStarted!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));
    c.active = { runId: run.runId, started, markStarted };
    let replaceMessageId: string | undefined;
    if (run.trigger === 'submit-message' && run.message) c.messages.push(run.message);
    if (run.trigger === 'regenerate-message') {
      const last = c.messages[c.messages.length - 1];
      if (last?.role === 'assistant') {
        replaceMessageId = last.id;
        c.messages.pop();
      }
    }
    stats.runs++;
    const p = execute(chatId, run.runId, run.trigger, run.message, replaceMessageId).finally(() => running.delete(p));
    running.add(p);
  }

  async function execute(chatId: string, runId: string, trigger: RunTrigger, userMessage: UIMessage | undefined, replaceMessageId?: string) {
    const channel = channelOf(chatId);
    const c = store.chat(chatId);
    const abort = new AbortController();
    let unwatch = () => {};
    try {
      const position = await publishRunStart(api, channel, { runId, trigger, userMessage, replaceMessageId });
      c.active!.checkpoint = { runId, chunks: [], seq: 0, position };
      c.active!.markStarted();
      unwatch = cancels.watch(channel, runId, position, () => abort.abort());
      const result = streamText({
        model: opts.model,
        messages: await convertToModelMessages(c.messages),
        abortSignal: abort.signal,
      });
      await publishRun({
        api,
        channel,
        runId,
        stream: toUIMessageStream({ stream: result.stream, originalMessages: c.messages, generateMessageId: () => crypto.randomUUID() }),
        signal: abort.signal,
        batchMs: opts.batchMs,
        checkpointMs: opts.checkpointMs,
        onCheckpoint: (cp) => {
          if (c.active?.runId === runId) c.active.checkpoint = cp;
        },
        onFinish: ({ message }) => {
          if (message && message.parts.length > 0) c.messages.push(message);
          c.active = undefined;
          c.finished.push(runId);
        },
      });
    } catch (e) {
      console.error('run failed', runId, e);
      if (c.active?.runId === runId) {
        c.active.markStarted();
        c.active = undefined;
        c.finished.push(runId);
        await api.publish(channel, { type: 'run-end', runId, status: 'error', error: String(e) } satisfies ChatEvent).catch(() => {});
      }
    } finally {
      unwatch();
    }
  }

  async function cancelRun(chatId: string, runId: string) {
    const ev: ChatEvent = { type: 'cancel', runId };
    await api.publish(channelOf(chatId), ev);
  }

  const user = 'demo';
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      const parts = url.pathname.split('/').filter(Boolean); // api, ...
      const body = req.method === 'POST' ? await readJson(req) : undefined;
      let out: unknown = {};
      if (parts[0] !== 'api') throw new HttpError(404, 'not found');
      if (parts[1] === 'token') out = { token: signToken(opts.tokenSecret, { sub: user }) };
      else if (parts[1] === 'chats' && parts[2]) {
        const chatId = parts[2];
        if (parts.length === 3 && req.method === 'GET') out = await snapshot(chatId);
        else if (parts[3] === 'subscription-token') out = { token: signToken(opts.tokenSecret, { sub: user, channel: channelOf(chatId) }) };
        else if (parts[3] === 'runs' && parts.length === 4) {
          startRun(chatId, body as any);
          res.statusCode = 202;
        } else if (parts[3] === 'runs' && parts[5] === 'cancel') await cancelRun(chatId, parts[4]);
        else throw new HttpError(404, 'not found');
      } else throw new HttpError(404, 'not found');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(out));
    } catch (e) {
      res.statusCode = e instanceof HttpError ? e.status : 500;
      res.end(JSON.stringify({ error: String((e as Error).message) }));
    }
  });

  return {
    server,
    store,
    stats,
    async close() {
      await Promise.allSettled([...running]);
      cancels.close();
      await new Promise((r) => server.close(r));
    },
  };
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  let s = '';
  for await (const chunk of req) s += chunk;
  return s ? JSON.parse(s) : {};
}

/** ChatBackend over the HTTP endpoints above, for the browser and tests. */
export function httpChatBackend(baseUrl: string) {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(baseUrl + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
  };
  return {
    load: (chatId: string) => call('GET', `/api/chats/${chatId}`),
    startRun: async (chatId: string, run: unknown) => void (await call('POST', `/api/chats/${chatId}/runs`, run)),
    cancelRun: async (chatId: string, runId: string) => void (await call('POST', `/api/chats/${chatId}/runs/${runId}/cancel`, {})),
    getSubscriptionToken: async (chatId: string) => (await call('POST', `/api/chats/${chatId}/subscription-token`, {})).token,
    getConnectionToken: async () => (await call('GET', '/api/token')).token,
  };
}
