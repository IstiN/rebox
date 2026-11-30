import type { Page } from 'playwright';
import { describe, expect, it, vi } from 'vitest';

import type { NavParams } from '../../src/render-cache.js';
import {
  isChallengeDocument,
  navigateWithChallengeRecovery,
  NETWORK_IDLE_TIMEOUT_MS,
  waitForRenderedContent,
} from '../../src/render-engine.js';

const challengeHtml = `<html><script src="https://shinatut.by/cdn-cgi/challenge-platform/h/b/orchestrate.js"></script><p>Checking your browser before accessing shinatut.by.</p></html>`;
const catalogHtml = '<html><main><h1>Шины 205/55 R16</h1><p>160,00 руб.</p><button>В корзину</button></main></html>';

function navParams(): NavParams {
  return {
    url: 'https://shinatut.by/catalog-tyres/r16/205-55-r16/zima/',
    waitUntil: 'domcontentloaded',
    timeoutMs: 60_000,
    viewportW: 1280,
    viewportH: 720,
    settleMs: 2_000,
  };
}

function mockPage() {
  return {
    goto: vi.fn().mockResolvedValue(null),
    reload: vi.fn().mockResolvedValue(null),
    waitForLoadState: vi.fn().mockResolvedValue(undefined),
    evaluate: vi.fn().mockResolvedValue(undefined),
    content: vi.fn().mockResolvedValue(catalogHtml),
    title: vi.fn().mockResolvedValue('Шины 205/55 R16'),
  };
}

function asPage(page: ReturnType<typeof mockPage>): Page {
  return page as unknown as Page;
}

describe('isChallengeDocument', () => {
  it('detects a Cloudflare challenge from its UI and script markers', () => {
    expect(isChallengeDocument(challengeHtml, 'shinatut.by')).toBe(true);
  });

  it('detects a challenge title even when the markup has no static marker', () => {
    expect(isChallengeDocument('<html></html>', 'Just a moment...')).toBe(true);
  });

  it('does not reject a healthy catalog that loads Cloudflare platform scripts', () => {
    const html = `${catalogHtml}<script src="/cdn-cgi/challenge-platform/h/b/scripts.js"></script>`;
    expect(isChallengeDocument(html, 'Шины 205/55 R16')).toBe(false);
  });
});

describe('waitForRenderedContent', () => {
  it('waits for bounded network idle before the hydration delay', async () => {
    const page = mockPage();
    const calls: string[] = [];
    page.waitForLoadState.mockImplementation(async () => {
      calls.push('idle');
    });
    page.evaluate.mockImplementation(async () => {
      calls.push('settle');
    });

    await waitForRenderedContent(asPage(page), 2_000);

    expect(page.waitForLoadState).toHaveBeenCalledWith('networkidle', {
      timeout: NETWORK_IDLE_TIMEOUT_MS,
    });
    expect(page.evaluate).toHaveBeenCalledWith(expect.any(Function), 2_000);
    expect(calls).toEqual(['idle', 'settle']);
  });

  it('continues after a network-idle timeout but propagates other failures', async () => {
    const page = mockPage();
    const timeout = new Error('network idle timed out');
    timeout.name = 'TimeoutError';
    page.waitForLoadState.mockRejectedValueOnce(timeout);

    await waitForRenderedContent(asPage(page), 0);
    expect(page.evaluate).not.toHaveBeenCalled();

    page.waitForLoadState.mockRejectedValueOnce(new Error('page closed'));
    await expect(waitForRenderedContent(asPage(page), 0)).rejects.toThrow('page closed');
  });
});

describe('navigateWithChallengeRecovery', () => {
  it('does not reload a healthy page', async () => {
    const page = mockPage();
    await navigateWithChallengeRecovery(asPage(page), navParams());

    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(page.reload).not.toHaveBeenCalled();
    expect(page.waitForLoadState).toHaveBeenCalledTimes(1);
  });

  it('reloads a challenge once and returns the recovered catalog', async () => {
    const page = mockPage();
    page.content.mockResolvedValueOnce(challengeHtml).mockResolvedValueOnce(catalogHtml);
    page.title.mockResolvedValueOnce('Just a moment...').mockResolvedValueOnce('Шины 205/55 R16');

    await navigateWithChallengeRecovery(asPage(page), navParams());

    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(page.reload).toHaveBeenCalledTimes(1);
    expect(page.waitForLoadState).toHaveBeenCalledTimes(2);
  });

  it('fails honestly instead of returning a persistent challenge', async () => {
    const page = mockPage();
    page.content.mockResolvedValue(challengeHtml);
    page.title.mockResolvedValue('Just a moment...');

    await expect(navigateWithChallengeRecovery(asPage(page), navParams())).rejects.toMatchObject({
      code: 'CHALLENGE_BLOCKED',
      status: 502,
    });
    expect(page.reload).toHaveBeenCalledTimes(1);
  });
});
