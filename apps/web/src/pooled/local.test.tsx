// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useRead } from './local.js';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('useRead', () => {
  it('stops polling once done returns true', async () => {
    vi.useFakeTimers();
    const responses = ['pending', 'success', 'pending'];
    const load = vi.fn(async () => responses.shift() ?? 'pending');
    let latest: ReturnType<typeof useRead<string>> | undefined;

    function Probe() {
      latest = useRead(
        'tx:0x1',
        load,
        1500,
        (status) => status === 'success' || status === 'reverted',
      );
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(<Probe />);
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(latest?.value).toBe('pending');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(latest?.value).toBe('success');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(latest?.value).toBe('success');

    await act(async () => {
      root.unmount();
    });
  });

  it('runs a queued refresh immediately after an in-flight read settles', async () => {
    vi.useFakeTimers();
    const first = deferred<string>();
    const second = deferred<string>();
    const load = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    let latest: ReturnType<typeof useRead<string>> | undefined;

    function Probe() {
      latest = useRead('pool:1', load, 3000);
      return null;
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(<Probe />);
    });
    expect(load).toHaveBeenCalledTimes(1);

    // Trigger refresh while the first read is still in flight.
    act(() => {
      latest?.refresh();
    });
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.reject(new Error('RPC unavailable'));
      await Promise.resolve();
    });
    expect(load).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.resolve('ok');
      await Promise.resolve();
    });
    expect(latest?.value).toBe('ok');
    expect(latest?.error).toBeUndefined();

    await act(async () => {
      root.unmount();
    });
  });
});
