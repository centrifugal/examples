import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Centrifuge } from 'centrifuge';
import WebSocket from 'ws';
import { AbstractChat, type ChatState, type ChatStatus, type UIMessage } from 'ai';
import { createBackend, httpChatBackend, type BackendOptions } from '../example/backend.js';
import { CentrifugoChatTransport, ChatSession, syncChat } from '../src/client.js';

export const SECRET = 'test-secret';
export const API_KEY = 'test-api-key';

export async function startCentrifugo(namespaces: object[]): Promise<{ url: string; stop: () => Promise<void>; proc: ChildProcess }> {
  const port = 18000 + Math.floor(Math.random() * 2000);
  const dir = mkdtempSync(join(tmpdir(), 'ai-sdk-chat-'));
  const config = {
    client: { token: { hmac_secret_key: SECRET }, allowed_origins: ['*'] },
    http_api: { key: API_KEY },
    http_server: { port },
    log: { level: 'error' },
    health: { enabled: true },
    channel: { namespaces },
  };
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  const proc = spawn(new URL('../bin/centrifugo', import.meta.url).pathname, ['-c', join(dir, 'config.json')], { stdio: 'inherit' });
  const url = `http://127.0.0.1:${port}`;
  await waitFor(async () => (await fetch(`${url}/health`).catch(() => undefined))?.ok === true, 10000);
  return {
    url,
    proc,
    stop: async () => {
      proc.kill('SIGTERM');
      await new Promise((r) => proc.once('exit', r));
    },
  };
}

export async function startBackend(opts: Omit<BackendOptions, 'apiKey' | 'tokenSecret'>) {
  const backend = createBackend({ ...opts, apiKey: API_KEY, tokenSecret: SECRET });
  await new Promise<void>((r) => backend.server.listen(0, '127.0.0.1', r));
  const port = (backend.server.address() as AddressInfo).port;
  return { ...backend, url: `http://127.0.0.1:${port}` };
}

class State implements ChatState<UIMessage> {
  status: ChatStatus = 'ready';
  error: Error | undefined;
  constructor(public messages: UIMessage[]) {}
  pushMessage = (m: UIMessage) => void (this.messages = [...this.messages, m]);
  popMessage = () => void (this.messages = this.messages.slice(0, -1));
  replaceMessage = (i: number, m: UIMessage) => {
    this.messages = [...this.messages];
    this.messages[i] = m;
  };
  snapshot = <T>(v: T): T => structuredClone(v);
}

/** The AI SDK chat without a UI framework: what useChat wraps. */
export class TestChat extends AbstractChat<UIMessage> {
  constructor(id: string, transport: CentrifugoChatTransport, messages: UIMessage[]) {
    super({ id, transport, state: new State(messages) });
  }
  setMessages(messages: UIMessage[]) {
    this.messages = messages;
  }
}

/** One browser tab: its own connection, chat session and AI SDK chat. */
export async function openTab(centrifugoUrl: string, backendUrl: string, chatId: string, opts: { centrifuge?: Centrifuge; namespace?: string } = {}) {
  const backend = httpChatBackend(backendUrl);
  const centrifuge =
    opts.centrifuge ??
    new Centrifuge(centrifugoUrl.replace(/^http/, 'ws') + '/connection/websocket', {
      websocket: WebSocket as any,
      getToken: backend.getConnectionToken,
    });
  if (!opts.centrifuge) centrifuge.connect();
  const session = new ChatSession(centrifuge, backend, chatId, { namespace: opts.namespace });
  await session.open();
  const chat = new TestChat(chatId, new CentrifugoChatTransport(session), [...session.messages]);
  const unsync = syncChat(session, chat);
  // What useChat({ resume: true }) does on mount.
  if (session.activeRunId) void chat.resumeStream();
  return {
    centrifuge,
    session,
    chat,
    close() {
      unsync();
      session.close();
      if (!opts.centrifuge) centrifuge.disconnect();
    },
  };
}

export function lastAssistantText(chat: TestChat): string {
  const m = [...chat.messages].reverse().find((m) => m.role === 'assistant');
  return (m?.parts ?? []).map((p) => (p.type === 'text' ? p.text : '')).join('');
}

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 15000, what = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
