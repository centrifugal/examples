import { Centrifuge, type Subscription } from 'centrifuge';
import WebSocket from 'ws';
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from 'ai';
import { CentrifugoApi, signToken } from './centrifugo-api.js';
import { compactChunks, type ChatEvent, type RunCheckpoint, type RunStatus, type RunTrigger, type StreamPosition } from './protocol.js';

export { CentrifugoApi, signToken } from './centrifugo-api.js';
export * from './protocol.js';

export interface PublishRunOptions {
  api: CentrifugoApi;
  channel: string;
  runId: string;
  stream: ReadableStream<UIMessageChunk>;
  /** How long chunks are collected before being published together. */
  batchMs?: number;
  /** How often the run checkpoint is reported, at most. */
  checkpointMs?: number;
  /** Persist the checkpoint: late joiners load it instead of replaying history. */
  onCheckpoint?: (checkpoint: RunCheckpoint) => void | Promise<void>;
  /** Called with the final assistant message before run-end is published. */
  onFinish?: (result: { message: UIMessage | undefined; status: RunStatus; error?: string }) => void | Promise<void>;
  /** Aborted when the run is cancelled: stops publishing (and should stop the model). */
  signal?: AbortSignal;
}

export async function publishRunStart(
  api: CentrifugoApi,
  channel: string,
  event: { runId: string; trigger: RunTrigger; userMessage?: UIMessage; replaceMessageId?: string },
): Promise<StreamPosition> {
  const data: ChatEvent = { type: 'run-start', ...event };
  return api.publish(channel, data, { idempotencyKey: `${event.runId}:start` });
}

/**
 * Publishes a UI message stream into a chat channel: chunks are batched,
 * published in order with idempotency keys (a retried publish is not
 * duplicated), checkpointed, and the run is closed with a run-end event.
 */
export async function publishRun(opts: PublishRunOptions): Promise<{ status: RunStatus; message?: UIMessage }> {
  const { api, channel, runId, batchMs = 40, checkpointMs = 500 } = opts;
  const [toPublish, toAssemble] = opts.stream.tee();
  const assembled = assemble(toAssemble);

  let pending: UIMessageChunk[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };

  let status: RunStatus = 'done';
  let error: string | undefined;

  const reading = (async () => {
    const reader = toPublish.getReader();
    const onAbort = () => reader.cancel().catch(() => {});
    opts.signal?.addEventListener('abort', onAbort);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.type === 'abort') status = 'aborted';
        if (value.type === 'error') {
          status = 'error';
          error = value.errorText;
        }
        pending.push(value);
        notify();
      }
    } catch (e) {
      if (!opts.signal?.aborted) {
        status = 'error';
        error = String(e);
      }
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      if (opts.signal?.aborted && status === 'done') status = 'aborted';
      ended = true;
      notify();
    }
  })();

  let seq = 0;
  let published: UIMessageChunk[] = [];
  let lastCheckpoint = 0;
  let position: StreamPosition | undefined;
  for (;;) {
    if (pending.length === 0) {
      if (ended) break;
      await new Promise<void>((r) => (wake = r));
      continue;
    }
    // Let the batch fill: one publication per batchMs, not per token.
    await sleep(batchMs);
    const chunks = pending;
    pending = [];
    seq++;
    const event: ChatEvent = { type: 'chunks', runId, seq, chunks };
    position = await withRetry(() => api.publish(channel, event, { idempotencyKey: `${runId}:${seq}` }));
    published = compactChunks(published.concat(chunks));
    if (opts.onCheckpoint && Date.now() - lastCheckpoint >= checkpointMs) {
      lastCheckpoint = Date.now();
      await opts.onCheckpoint({ runId, chunks: published, seq, position });
    }
  }
  await reading;
  if (opts.signal?.aborted) status = 'aborted';

  const message = await assembled;
  await opts.onFinish?.({ message, status, error });
  const end: ChatEvent = { type: 'run-end', runId, status, error };
  await withRetry(() => api.publish(channel, end, { idempotencyKey: `${runId}:end` }));
  return { status, message };
}

async function assemble(stream: ReadableStream<UIMessageChunk>): Promise<UIMessage | undefined> {
  let last: UIMessage | undefined;
  try {
    for await (const m of readUIMessageStream({ stream, terminateOnError: false })) last = m;
  } catch {
    // The publishing side reports stream errors.
  }
  return last;
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts) throw e;
      await sleep(100 * 2 ** i);
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Delivers cancel requests to the process generating a run, whichever
 * backend instance received them: the backend publishes a cancel event into
 * the chat channel, and the generating process – subscribed to the channel
 * from the run start – aborts the run.
 */
export class CancelListener {
  private readonly centrifuge: Centrifuge;
  private readonly runs = new Map<string, { channel: string; abort: () => void }>();
  private readonly subs = new Map<string, { sub: Subscription; refs: number }>();

  constructor(opts: { wsUrl: string; tokenSecret: string; user?: string }) {
    const user = opts.user ?? 'ai-backend';
    this.centrifuge = new Centrifuge(opts.wsUrl, {
      websocket: WebSocket as any,
      token: signToken(opts.tokenSecret, { sub: user }),
      getToken: async () => signToken(opts.tokenSecret, { sub: user }),
    });
    this.secret = opts.tokenSecret;
    this.user = user;
    this.centrifuge.connect();
  }
  private readonly secret: string;
  private readonly user: string;

  /** Calls abort when a cancel for runId arrives. Returns a function to stop watching. */
  watch(channel: string, runId: string, since: StreamPosition, abort: () => void): () => void {
    this.runs.set(runId, { channel, abort });
    let entry = this.subs.get(channel);
    if (!entry) {
      const sub = this.centrifuge.newSubscription(channel, {
        recoverable: true,
        since,
        getToken: async () => signToken(this.secret, { sub: this.user, channel }),
      });
      sub.on('publication', (ctx) => {
        const ev = ctx.data as ChatEvent;
        if (ev.type === 'cancel') this.runs.get(ev.runId)?.abort();
      });
      sub.subscribe();
      entry = { sub, refs: 0 };
      this.subs.set(channel, entry);
    }
    entry.refs++;
    return () => {
      this.runs.delete(runId);
      const e = this.subs.get(channel);
      if (e && --e.refs === 0) {
        this.subs.delete(channel);
        this.centrifuge.removeSubscription(e.sub);
      }
    };
  }

  close() {
    this.centrifuge.disconnect();
  }
}
