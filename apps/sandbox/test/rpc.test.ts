import { describe, expect, it } from 'vitest';
import { connect, serve } from '../src/worker/rpc.js';
import { GateClosedError, TradeInputError } from '../src/engine/errors.js';

function pair<T extends object>(target: T) {
  const { port1, port2 } = new MessageChannel();
  serve(port1, target);
  const remote = connect<T>(port2);
  return { remote, close: () => (port1.close(), port2.close()) };
}

describe('rpc', () => {
  it('round-trips values including bigint', async () => {
    const { remote, close } = pair({ echo: async (v: { n: bigint; s: string[] }) => ({ ...v, n: v.n + 1n }) });
    expect(await remote.echo({ n: 2n ** 70n, s: ['a'] })).toEqual({ n: 2n ** 70n + 1n, s: ['a'] });
    close();
  });

  it('rejects with a rebuilt GateClosedError carrying reason', async () => {
    const { remote, close } = pair({
      a: async () => {
        throw new GateClosedError('STALE');
      },
      b: async () => {
        throw new TradeInputError('nope');
      },
      c: async () => {
        throw new RangeError('boom');
      },
    });
    const e = await remote.a().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GateClosedError);
    expect((e as GateClosedError).reason).toBe('STALE');
    expect(await remote.b().catch((x: unknown) => x)).toBeInstanceOf(TradeInputError);
    const c = (await remote.c().catch((x: unknown) => x)) as Error;
    expect(c).toBeInstanceOf(Error);
    expect([c.name, c.message]).toEqual(['RangeError', 'boom']);
    close();
  });

  it('concurrent calls resolve to their own ids', async () => {
    const { remote, close } = pair({
      delay: (ms: number, v: string) => new Promise<string>((r) => setTimeout(() => r(v), ms)),
    });
    const r = await Promise.all([remote.delay(30, 'slow'), remote.delay(1, 'fast'), remote.delay(10, 'mid')]);
    expect(r).toEqual(['slow', 'fast', 'mid']);
    close();
  });
});
