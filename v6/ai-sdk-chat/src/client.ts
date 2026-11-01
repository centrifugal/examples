import type { Centrifuge, Subscription } from 'centrifuge';
import type { ChatTransport, UIMessage, UIMessageChunk } from 'ai';
import type { ChatEvent, ChatSnapshot, RunStatus, RunTrigger } from './protocol.js';

export * from './protocol.js';

/** The backend endpoints a chat session uses. */
export interface ChatBackend {
  /** Loads the chat: finished messages, the run in flight, the channel position. */
  load(chatId: string): Promise<ChatSnapshot>;
  /** Starts a run. Must not wait for the response to be generated. */
  startRun(chatId: string, run: { runId: string; trigger: RunTrigger; message?: UIMessage; messageId?: string }): Promise<void>;
  /** Requests cancellation of a run. */
  cancelRun(chatId: string, runId: string): Promise<void>;
  /** Subscription token for the chat channel. */
  getSubscriptionToken?(chatId: string, channel: string): Promise<string>;
}

interface Run {
  id: string;
  /** Every chunk of the run so far, from its start. */
  chunks: UIMessageChunk[];
  /** Highest chunk batch applied: replayed batches are skipped. */
  seq: number;
  status?: RunStatus;
  error?: string;
  readers: Set<ReadableStreamDefaultController<UIMessageChunk>>;
}

export interface RemoteRun {
  runId: string;
  trigger: RunTrigger;
  userMessage?: UIMessage;
  replaceMessageId?: string;
}

/**
 * A chat bound to its Centrifugo channel. Keeps the run in flight – from
 * the loaded checkpoint, recovered and live chunks – and serves it as UI
 * message streams to any number of readers.
 */
export class ChatSession {
  readonly chatId: string;
  readonly channel: string;
  messages: UIMessage[] = [];
  private sub?: Subscription;
  private active?: Run;
  private readonly finished = new Set<string>();
  private readonly local = new Set<string>();
  private remoteRunListeners = new Set<(run: RemoteRun) => void>();
  private resyncListeners = new Set<() => void>();
  private runEndListeners = new Set<(runId: string, status: RunStatus) => void>();

  constructor(
    private readonly centrifuge: Centrifuge,
    private readonly backend: ChatBackend,
    chatId: string,
    opts: { namespace?: string } = {},
  ) {
    this.chatId = chatId;
    this.channel = `${opts.namespace ?? 'chat'}:${chatId}`;
  }

  /**
   * Loads the chat and subscribes to its channel. The subscription's
   * getState loads the chat snapshot – the SDK calls it on the first
   * subscribe and again whenever the channel can't recover what this client
   * missed, then subscribes from the position it returns.
   */
  async open(): Promise<void> {
    let loaded = false;
    const sub = this.centrifuge.newSubscription(this.channel, {
      getState: async () => {
        const snapshot = await this.backend.load(this.chatId);
        for (const r of this.active?.readers ?? []) safeClose(r);
        this.apply(snapshot);
        if (loaded) for (const l of this.resyncListeners) l();
        loaded = true;
        // A run in flight: subscribe from its checkpoint, the chunks before
        // it come with the snapshot.
        return snapshot.activeRun?.position ?? snapshot.position;
      },
      getToken: this.backend.getSubscriptionToken
        ? () => this.backend.getSubscriptionToken!(this.chatId, this.channel)
        : undefined,
    });
    this.sub = sub;
    sub.on('publication', (ctx) => this.onEvent(ctx.data as ChatEvent));
    const subscribed = new Promise<void>((resolve, reject) => {
      sub.once('subscribed', () => resolve());
      sub.once('unsubscribed', (ctx) => reject(new Error(ctx.reason)));
    });
    sub.subscribe();
    await subscribed;
  }

  close() {
    for (const r of this.active?.readers ?? []) safeClose(r);
    if (this.sub) this.centrifuge.removeSubscription(this.sub);
    this.sub = undefined;
  }

  private apply(snapshot: ChatSnapshot) {
    this.messages = snapshot.messages;
    for (const id of snapshot.finishedRunIds) this.finished.add(id);
    const cp = snapshot.activeRun;
    // The checkpoint holds the batches up to cp.seq; later ones are
    // recovered from the channel, subscribed from the checkpoint position.
    this.active = cp ? { id: cp.runId, chunks: [...cp.chunks], seq: cp.seq, readers: new Set() } : undefined;
  }

  /** The run in flight, if any. */
  get activeRunId(): string | undefined {
    return this.active && !this.active.status ? this.active.id : undefined;
  }

  /** Starts a run from this client; chunks are streamed as they are published. */
  async startRun(run: { trigger: RunTrigger; message?: UIMessage; messageId?: string }, signal?: AbortSignal) {
    const runId = crypto.randomUUID();
    this.local.add(runId);
    // Create the run before asking the backend to start it: its first chunks
    // may arrive before startRun returns.
    this.active = { id: runId, chunks: [], seq: 0, readers: new Set() };
    const stream = this.read(runId, signal, true);
    try {
      await this.backend.startRun(this.chatId, { runId, ...run });
    } catch (e) {
      for (const r of this.active?.readers ?? []) safeClose(r);
      if (this.active?.id === runId) this.active = undefined;
      throw e;
    }
    return stream;
  }

  /** Stream of the run in flight from its start, or null. */
  resume(signal?: AbortSignal): ReadableStream<UIMessageChunk> | null {
    const id = this.activeRunId;
    return id ? this.read(id, signal, false) : null;
  }

  async cancel(runId = this.activeRunId) {
    if (runId) await this.backend.cancelRun(this.chatId, runId);
  }

  /** Runs started by another device or tab of the chat. */
  onRemoteRun(cb: (run: RemoteRun) => void) {
    this.remoteRunListeners.add(cb);
    return () => this.remoteRunListeners.delete(cb);
  }
  /** The session reloaded the chat: open streams were closed. */
  onResync(cb: () => void) {
    this.resyncListeners.add(cb);
    return () => this.resyncListeners.delete(cb);
  }
  onRunEnd(cb: (runId: string, status: RunStatus) => void) {
    this.runEndListeners.add(cb);
    return () => this.runEndListeners.delete(cb);
  }

  private read(runId: string, signal: AbortSignal | undefined, cancelOnAbort: boolean): ReadableStream<UIMessageChunk> {
    let ctrl!: ReadableStreamDefaultController<UIMessageChunk>;
    const detach = () => {
      this.active?.readers.delete(ctrl);
    };
    return new ReadableStream<UIMessageChunk>({
      start: (c) => {
        ctrl = c;
        const run = this.active!;
        for (const chunk of run.chunks) c.enqueue(chunk);
        if (run.status) return finish(c, run);
        run.readers.add(c);
        signal?.addEventListener('abort', () => {
          detach();
          safeClose(c);
          if (cancelOnAbort) void this.cancel(runId);
        });
      },
      cancel: detach,
    });
  }

  private onEvent(ev: ChatEvent) {
    if (this.finished.has(ev.runId)) return;
    switch (ev.type) {
      case 'run-start': {
        if (this.active?.id === ev.runId) return;
        this.active = { id: ev.runId, chunks: [], seq: 0, readers: new Set() };
        if (ev.userMessage && !this.messages.some((m) => m.id === ev.userMessage!.id)) this.messages.push(ev.userMessage);
        if (!this.local.has(ev.runId)) for (const l of this.remoteRunListeners) l(ev);
        return;
      }
      case 'chunks': {
        const run = this.active;
        // Recovery delivers every batch after the snapshot exactly once and
        // in order; seq only guards against a batch also in the checkpoint.
        if (run?.id !== ev.runId || ev.seq <= run.seq) return;
        run.seq = ev.seq;
        for (const chunk of ev.chunks) {
          run.chunks.push(chunk);
          for (const r of run.readers) r.enqueue(chunk);
        }
        return;
      }
      case 'run-end': {
        this.finished.add(ev.runId);
        const run = this.active;
        if (run?.id !== ev.runId) return;
        run.status = ev.status;
        run.error = ev.error;
        for (const r of run.readers) finish(r, run);
        run.readers.clear();
        for (const l of this.runEndListeners) l(ev.runId, ev.status);
        return;
      }
    }
  }
}

function finish(c: ReadableStreamDefaultController<UIMessageChunk>, run: Run) {
  if (run.status === 'error' && !run.chunks.some((ch) => ch.type === 'error')) {
    c.enqueue({ type: 'error', errorText: run.error ?? 'generation failed' });
  }
  safeClose(c);
}

function safeClose(c: ReadableStreamDefaultController<unknown>) {
  try {
    c.close();
  } catch {
    // Already closed.
  }
}

/**
 * Keeps a chat in sync with runs started elsewhere – another tab, device or
 * user of the same chat – and with a session resync: the new user message
 * appears and the response streams in, as if this client had sent it.
 */
export function syncChat<M extends UIMessage>(
  session: ChatSession,
  chat: { messages: M[]; setMessages(messages: M[]): void; resumeStream(): Promise<void> },
): () => void {
  const offRemote = session.onRemoteRun((run) => {
    let messages = chat.messages;
    if (run.replaceMessageId) messages = messages.filter((m) => m.id !== run.replaceMessageId);
    if (run.userMessage && !messages.some((m) => m.id === run.userMessage!.id)) messages = [...messages, run.userMessage as M];
    chat.setMessages(messages);
    void chat.resumeStream();
  });
  const offResync = session.onResync(() => {
    chat.setMessages([...session.messages] as M[]);
    if (session.activeRunId) void chat.resumeStream();
  });
  return () => {
    offRemote();
    offResync();
  };
}

/**
 * ChatTransport for the AI SDK (useChat / Chat): sending starts a run on the
 * backend and streams it from the chat channel; resuming attaches to the run
 * in flight, from its start.
 */
export class CentrifugoChatTransport<M extends UIMessage = UIMessage> implements ChatTransport<M> {
  readonly resumeStreamIsReplay = true;
  constructor(private readonly session: ChatSession) {}

  async sendMessages(opts: Parameters<ChatTransport<M>['sendMessages']>[0]) {
    const last = opts.messages[opts.messages.length - 1];
    return this.session.startRun(
      {
        trigger: opts.trigger,
        message: opts.trigger === 'submit-message' ? last : undefined,
        messageId: opts.messageId,
      },
      opts.abortSignal,
    );
  }

  async reconnectToStream(opts: Parameters<ChatTransport<M>['reconnectToStream']>[0]) {
    return this.session.resume(opts.abortSignal);
  }
}
