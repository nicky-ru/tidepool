import { describe, expect, it } from 'vitest';
import { rpcLogRangeLimit } from './index.js';

describe('rpcLogRangeLimit', () => {
  it('parses Base Sepolia eth_getLogs range limits from details', () => {
    expect(
      rpcLogRangeLimit({
        details: 'eth_getLogs is limited to a 10000 range',
      }),
    ).toBe(10_000n);
  });

  it('parses Unichain and OP-Stack maximum block range formats', () => {
    expect(
      rpcLogRangeLimit({
        shortMessage: 'RPC error: exceeds maximum block range: 2000',
      }),
    ).toBe(2_000n);
    expect(
      rpcLogRangeLimit(new Error('Maximum block range is 5000 blocks')),
    ).toBe(5_000n);
    expect(
      rpcLogRangeLimit({
        message: 'max block range of 1500 exceeded',
      }),
    ).toBe(1_500n);
    expect(
      rpcLogRangeLimit({
        details: 'eth_getLogs block range exceeds 1000 blocks',
      }),
    ).toBe(1_000n);
  });

  it('parses Alchemy up to a N block range errors', () => {
    expect(
      rpcLogRangeLimit({
        details:
          'Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range.',
      }),
    ).toBe(10n);
    expect(
      rpcLogRangeLimit({
        message: 'eth_getLogs requests with up to a 500 block range',
      }),
    ).toBe(500n);
  });

  it('inspects nested cause chains up to depth 4 and guards cycles', () => {
    const depth4 = {
      message: 'outer',
      cause: {
        message: 'level 1',
        cause: {
          shortMessage: 'level 2',
          cause: {
            message: 'level 3',
            cause: {
              details: 'exceeds max block range 2500',
            },
          },
        },
      },
    };
    expect(rpcLogRangeLimit(depth4)).toBe(2_500n);

    const depth5 = {
      message: 'outer',
      cause: depth4,
    };
    expect(rpcLogRangeLimit(depth5)).toBeUndefined();

    const cyclic: { message: string; cause?: unknown } = {
      message: 'no range limit here',
    };
    cyclic.cause = cyclic;
    expect(rpcLogRangeLimit(cyclic)).toBeUndefined();
  });

  it('returns undefined for unrelated or zero-limit errors', () => {
    expect(rpcLogRangeLimit(null)).toBeUndefined();
    expect(rpcLogRangeLimit(undefined)).toBeUndefined();
    expect(rpcLogRangeLimit({ message: 'execution reverted' })).toBeUndefined();
    expect(
      rpcLogRangeLimit({ details: 'eth_getLogs is limited to a 0 range' }),
    ).toBeUndefined();
  });
});
