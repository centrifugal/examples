import { createHmac } from 'node:crypto';
import type { StreamPosition } from './protocol.js';

/** Minimal client for the Centrifugo HTTP server API. */
export class CentrifugoApi {
  /**
   * With batchMs set, publishes made within batchMs of each other – from
   * all runs of this process – are sent as one batch request. Each run
   * publishes one batch at a time, so commands of a batch never belong to
   * the same channel stream and may run in parallel.
   */
  constructor(
    private readonly url: string,
    private readonly apiKey: string,
    private readonly opts: { batchMs?: number; maxBatch?: number } = {},
  ) {}

  private queue: { cmd: object; resolve: (r: any) => void; reject: (e: Error) => void }[] = [];
  private flushTimer?: ReturnType<typeof setTimeout>;

  private async call<T>(method: string, params: object): Promise<T> {
    const res = await fetch(`${this.url}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': this.apiKey },
      body: JSON.stringify(params),
    });
    if (!res.ok) throw new Error(`centrifugo ${method}: HTTP ${res.status}`);
    const body = (await res.json()) as { error?: { code: number; message: string }; result?: T };
    if (body.error) throw new Error(`centrifugo ${method}: ${body.error.code} ${body.error.message}`);
    return (body.result ?? {}) as T;
  }

  /** Publishes data and returns its position in the channel stream. */
  async publish(channel: string, data: unknown, opts: { idempotencyKey?: string } = {}): Promise<StreamPosition> {
    const params = { channel, data, idempotency_key: opts.idempotencyKey };
    const r: { offset?: number; epoch?: string } = this.opts.batchMs
      ? await this.enqueue({ publish: params })
      : await this.call('publish', params);
    return { offset: r.offset ?? 0, epoch: r.epoch ?? '' };
  }

  private enqueue(cmd: object): Promise<any> {
    return new Promise((resolve, reject) => {
      this.queue.push({ cmd, resolve, reject });
      if (this.queue.length >= (this.opts.maxBatch ?? 1000)) this.flush();
      else this.flushTimer ??= setTimeout(() => this.flush(), this.opts.batchMs);
    });
  }

  private flush() {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    const items = this.queue;
    this.queue = [];
    if (items.length === 0) return;
    this.call<{ replies?: { error?: { code: number; message: string }; publish?: object }[] }>('batch', {
      commands: items.map((i) => i.cmd),
      parallel: true,
    }).then(
      (r) =>
        items.forEach((item, idx) => {
          const reply = r.replies?.[idx];
          if (reply?.error) item.reject(new Error(`centrifugo publish: ${reply.error.code} ${reply.error.message}`));
          else item.resolve(reply?.publish ?? {});
        }),
      (e) => items.forEach((item) => item.reject(e)),
    );
  }

  /** Current top position of a channel stream. */
  async position(channel: string): Promise<StreamPosition> {
    const r = await this.call<{ offset?: number; epoch?: string }>('history', { channel, limit: 0 });
    return { offset: r.offset ?? 0, epoch: r.epoch ?? '' };
  }
}

/** Signs an HS256 JWT – enough for connection and subscription tokens. */
export function signToken(secret: string, claims: Record<string, unknown>, ttlSeconds = 3600): string {
  const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const payload = { ...claims, exp: Math.floor(Date.now() / 1000) + ttlSeconds };
  const unsigned = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}`;
  const sig = createHmac('sha256', secret).update(unsigned).digest('base64url');
  return `${unsigned}.${sig}`;
}
