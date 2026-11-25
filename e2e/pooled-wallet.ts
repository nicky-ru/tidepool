import type { Page } from '@playwright/test';

declare global {
  interface Window {
    pooledTestWallet: {
      useAccount(next: string): void;
      declineNextSwitch(): void;
      declineNextSignature(): void;
    };
  }
}

export async function installPooledWallet(
  page: Page,
  urls: ReadonlyMap<number, string>,
  startingAccount: string,
) {
  await page.route(/\/__fixture-wallet\/\d+$/, async (route) => {
    const chain = new URL(route.request().url()).pathname.split('/').at(-1);
    const url = urls.get(Number(chain));
    if (!url) {
      await route.abort();
      return;
    }
    const response = await route.fetch({ url, maxRedirects: 0 });
    await route.fulfill({ response });
  });
  await page.addInitScript((initial) => {
    let account = sessionStorage.getItem('fixture-wallet-account') ?? initial;
    let chainId = sessionStorage.getItem('fixture-wallet-chain') ?? '0x1';
    let connected =
      sessionStorage.getItem('fixture-wallet-connected') === 'yes';
    let declineSwitch = false;
    let declineSignature = false;
    const listeners = new Map<string, Set<(value: unknown) => void>>();
    function emit(event: string, value: unknown) {
      listeners.get(event)?.forEach((listener) => listener(value));
    }
    const denied = () =>
      Object.assign(new Error('User rejected the request'), { code: 4001 });
    Object.defineProperty(window, 'ethereum', {
      value: {
        on(event: string, listener: (value: unknown) => void) {
          if (!listeners.has(event)) listeners.set(event, new Set());
          listeners.get(event)!.add(listener);
        },
        removeListener(event: string, listener: (value: unknown) => void) {
          listeners.get(event)?.delete(listener);
        },
        async request({
          method,
          params,
        }: {
          method: string;
          params?: unknown[];
        }) {
          switch (method) {
            case 'eth_requestAccounts':
              connected = true;
              sessionStorage.setItem('fixture-wallet-connected', 'yes');
              emit('accountsChanged', [account]);
              return [account];
            case 'eth_accounts':
              return connected ? [account] : [];
            case 'eth_chainId':
              return chainId;
            case 'wallet_switchEthereumChain': {
              if (declineSwitch) {
                declineSwitch = false;
                throw denied();
              }
              chainId = (params?.[0] as { chainId: string }).chainId;
              sessionStorage.setItem('fixture-wallet-chain', chainId);
              emit('chainChanged', chainId);
              return null;
            }
          }
          if (
            declineSignature &&
            [
              'eth_sendTransaction',
              'personal_sign',
              'eth_signTypedData_v4',
            ].includes(method)
          ) {
            declineSignature = false;
            throw denied();
          }
          const response = await fetch('/__fixture-wallet/' + Number(chainId), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method,
              params: params ?? [],
            }),
          });
          const payload = (await response.json()) as {
            result: unknown;
            error?: { message: string; code: number };
          };
          if (payload.error)
            throw Object.assign(new Error(payload.error.message), {
              code: payload.error.code,
            });
          return payload.result;
        },
      },
    });
    window.pooledTestWallet = {
      useAccount(next) {
        account = next;
        sessionStorage.setItem('fixture-wallet-account', account);
        if (connected) emit('accountsChanged', [account]);
      },
      declineNextSwitch() {
        declineSwitch = true;
      },
      declineNextSignature() {
        declineSignature = true;
      },
    };
  }, startingAccount);
}
