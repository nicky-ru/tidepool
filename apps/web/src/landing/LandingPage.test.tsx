// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { pooledTestnetDeployment } from '@reactive402/shared/pooled';
import { afterEach, describe, expect, it, vi } from 'vitest';
import LandingPage, { OnboardingStatus } from './LandingPage.js';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

describe('LandingPage', () => {
  it.each([
    [
      { onboarding: { enabled: false, acceptedChains: [] } },
      'currently unavailable',
    ],
    [
      { onboarding: { enabled: true, acceptedChains: [84532] } },
      'Base Sepolia',
    ],
    [{ invalid: true }, 'could not be loaded'],
  ])('reports manifest availability', async (body, expected) => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => body }),
    );
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(<OnboardingStatus />);
    });
    expect(container.textContent).toContain(expected);
    await act(async () => {
      root.unmount();
    });
  });

  it('renders live pooledTestnetDeployment release, addresses, and discovery links', async () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () => {
      root.render(<LandingPage />);
    });

    expect(container.textContent).toContain(pooledTestnetDeployment.release);

    const hrefs = Array.from(container.querySelectorAll('a')).map((a) =>
      a.getAttribute('href'),
    );
    expect(hrefs).toContain('/SKILL.md');
    expect(hrefs).toContain('/llms.txt');
    expect(hrefs).toContain('/api/v1/manifest');
    expect(hrefs).toContain('/.well-known/agent-registration.json');
    expect(hrefs).toContain(
      `https://lasna.reactscan.net/address/${pooledTestnetDeployment.coordinator.address}`,
    );
    expect(hrefs).toContain(
      `https://sepolia.basescan.org/address/${pooledTestnetDeployment.routes[0]!.router}`,
    );
    expect(hrefs).toContain(
      `https://sepolia.uniscan.xyz/address/${pooledTestnetDeployment.routes[1]!.router}`,
    );

    await act(async () => {
      root.unmount();
    });
  });
});
