import { GateClosedError, TradeInputError } from '../engine/errors.js';

/** The slice of MessagePort / DedicatedWorkerGlobalScope / Worker that the RPC needs. */
export interface MessagePortLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (e: MessageEvent) => void): void;
  start?(): void;
}

export interface Request {
  id: number;
  method: string;
  args: unknown[];
}
export interface WireError {
  name: string;
  message: string;
  reason?: string;
}
export type Response = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: WireError };

export type Remote<T> = {
  [K in keyof T as T[K] extends (...a: never[]) => unknown ? K : never]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never;
};

const isRequest = (d: unknown): d is Request => typeof d === 'object' && d !== null && typeof (d as Request).id === 'number' && typeof (d as Request).method === 'string';
const isResponse = (d: unknown): d is Response => typeof d === 'object' && d !== null && typeof (d as Response).id === 'number' && typeof (d as Response).ok === 'boolean';

function toWire(e: unknown): WireError {
  if (e instanceof Error) {
    const reason = (e as { reason?: unknown }).reason;
    return { name: e.name, message: e.message, ...(typeof reason === 'string' ? { reason } : {}) };
  }
  return { name: 'Error', message: String(e) };
}

function fromWire(w: WireError): Error {
  if (w.name === 'GateClosedError') {
    const e = new GateClosedError(w.reason ?? '');
    e.message = w.message;
    return e;
  }
  if (w.name === 'TradeInputError') return new TradeInputError(w.message);
  const e = new Error(w.message);
  e.name = w.name;
  return e;
}

/** Answers each request by calling the same-named method on `target`. */
export function serve(port: MessagePortLike, target: object): void {
  port.addEventListener('message', (ev) => {
    const d: unknown = ev.data;
    if (!isRequest(d)) return;
    const fn = (target as Record<string, unknown>)[d.method];
    const run = typeof fn === 'function' ? (async () => (fn as (...a: unknown[]) => unknown).apply(target, d.args))() : Promise.reject(new Error(`rpc: unknown method ${d.method}`));
    run.then(
      (value) => port.postMessage({ id: d.id, ok: true, value } satisfies Response),
      (error: unknown) => port.postMessage({ id: d.id, ok: false, error: toWire(error) } satisfies Response),
    );
  });
  port.start?.();
}

/**
 * A proxy whose every method call is a request to the peer's `serve`.
 * `onDeath` receives a `fail` function: calling it rejects every pending call, and every later call, with that error.
 */
export function connect<T extends object>(port: MessagePortLike, onDeath?: (fail: (reason: Error) => void) => void): Remote<T> {
  let next = 0;
  let dead: Error | null = null;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  port.addEventListener('message', (ev) => {
    const d: unknown = ev.data;
    if (!isResponse(d)) return;
    const p = pending.get(d.id);
    if (p === undefined) return;
    pending.delete(d.id);
    if (d.ok) p.resolve(d.value);
    else p.reject(fromWire(d.error));
  });
  onDeath?.((reason) => {
    dead ??= reason;
    for (const p of pending.values()) p.reject(dead);
    pending.clear();
  });
  port.start?.();
  return new Proxy({} as Remote<T>, {
    get: (_t, method) => {
      if (typeof method !== 'string' || method === 'then') return undefined; // not thenable: `await remote` must not hang
      return (...args: unknown[]) =>
        new Promise((resolve, reject) => {
          if (dead !== null) return reject(dead);
          const id = next++;
          pending.set(id, { resolve, reject });
          port.postMessage({ id, method, args } satisfies Request);
        });
    },
  });
}
