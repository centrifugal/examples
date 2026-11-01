import type { UIMessage, UIMessageChunk } from 'ai';

/** Stream position in a Centrifugo channel. */
export interface StreamPosition {
  offset: number;
  epoch: string;
}

export type RunTrigger = 'submit-message' | 'regenerate-message';

export type RunStatus = 'done' | 'aborted' | 'error';

/**
 * Events published into a chat channel. Every event carries the run it
 * belongs to: a chat has at most one active run (one assistant response
 * being generated) at a time.
 */
export type ChatEvent =
  | {
      type: 'run-start';
      runId: string;
      trigger: RunTrigger;
      /** The user message the run answers (submit-message only). */
      userMessage?: UIMessage;
      /** For regenerate-message: the assistant message being replaced. */
      replaceMessageId?: string;
    }
  | { type: 'chunks'; runId: string; seq: number; chunks: UIMessageChunk[] }
  | { type: 'run-end'; runId: string; status: RunStatus; error?: string }
  | { type: 'cancel'; runId: string };

/**
 * A run in flight as stored by the backend: the chunks produced so far,
 * compacted, and the channel position they cover. A client that loads the
 * chat replays these chunks and subscribes from `position` – so how much a
 * late joiner can catch up does not depend on the channel history size.
 */
export interface RunCheckpoint {
  runId: string;
  /** The run's chunks so far, compacted. */
  chunks: UIMessageChunk[];
  /** The last chunk batch included. */
  seq: number;
  /** Channel position of that batch (of run-start when seq is 0). */
  position: StreamPosition;
}

/** What a client loads before subscribing to a chat channel. */
export interface ChatSnapshot {
  messages: UIMessage[];
  /** Channel position read before `messages`: events after it are replayed. */
  position: StreamPosition;
  activeRun?: RunCheckpoint;
  /** Recently finished runs: their replayed events are ignored. */
  finishedRunIds: string[];
}

/**
 * Merges the deltas of each text, reasoning and tool input part into one
 * chunk, keeping all other chunks in order. Replaying the compacted chunks
 * builds the same message as replaying the original ones.
 */
export function compactChunks(chunks: UIMessageChunk[]): UIMessageChunk[] {
  const out: UIMessageChunk[] = [];
  const open = new Map<string, number>();
  for (const chunk of chunks) {
    const key = deltaKey(chunk);
    if (key === undefined) {
      if (chunk.type === 'text-end' || chunk.type === 'reasoning-end') open.delete(`${chunk.type.split('-')[0]}:${chunk.id}`);
      if (chunk.type === 'tool-input-available' || chunk.type === 'tool-input-error') open.delete(`tool:${chunk.toolCallId}`);
      out.push(chunk);
      continue;
    }
    const idx = open.get(key);
    if (idx === undefined) {
      open.set(key, out.length);
      out.push({ ...chunk });
      continue;
    }
    const prev = out[idx] as any;
    if (chunk.type === 'tool-input-delta') prev.inputTextDelta += chunk.inputTextDelta;
    else prev.delta += (chunk as any).delta;
  }
  return out;
}

function deltaKey(chunk: UIMessageChunk): string | undefined {
  switch (chunk.type) {
    case 'text-delta':
      return `text:${chunk.id}`;
    case 'reasoning-delta':
      return `reasoning:${chunk.id}`;
    case 'tool-input-delta':
      return `tool:${chunk.toolCallId}`;
    default:
      return undefined;
  }
}

export function chatChannel(namespace: string, chatId: string): string {
  return `${namespace}:${chatId}`;
}
