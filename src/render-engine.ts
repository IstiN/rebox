import { chromium, type Browser, type Page } from 'playwright';

import {
  buildChromeLikeUserAgent,
  CHROMIUM_STEALTH_LAUNCH_ARGS,
  patchNavigatorWebdriver,
} from './chromium-stealth.js';
import type { Config } from './config.js';
import { ReboxHttpError } from './errors.js';
import { scrollPageForLazyContent } from './full-page-scroll.js';
import { expandNestedScrollRootsForFullPage } from './nested-scroll-unwrap.js';
import type { NavParams, RenderSnapshot, ScreenshotSpec } from './render-cache.js';
import { screenshotCacheKey } from './render-cache.js';

export class Limiter {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.active++;
        resolve();
      });
    });
  }

  private release(): void {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }
}

export const NETWORK_IDLE_TIMEOUT_MS = 10_000;

/** Cloudflare marker scripts can also occur on healthy pages; require challenge UI copy too. */
export function isChallengeDocument(html: string, title: string): boolean {
  if (/^(?:just a moment(?:\.{3})?|attention required!|please wait\.\.\.|one moment(?:\.{3})?)\s*(?:\||$)/i.test(title.trim())) {
    return true;
  }

  const challengeUi = /window\._cf_chl_opt|id=["']challenge-(?:form|stage)["']|cf-browser-verification/i.test(html);
  const challengeScript = /cdn-cgi\/challenge-platform|challenge-platform\/|cf-chl-/i.test(html);
  const verificationCopy = /checking your browser|checking if the site connection is secure|verify you are human|enable javascript and cookies to continue|performing security verification|проверка браузера|подтвердите, что вы человек/i.test(html);
  return challengeUi || (challengeScript && verificationCopy);
}

/** Wait for late XHR rendering as well as the configured hydration delay. */
export async function waitForRenderedContent(page: Page, settleMs: number): Promise<void> {
  try {
    await page.waitForLoadState('networkidle', { timeout: NETWORK_IDLE_TIMEOUT_MS });
  } catch (e) {
    if (!(e instanceof Error) || e.name !== 'TimeoutError') throw e;
  }

  if (settleMs > 0) {
    await page.evaluate(
      (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
      settleMs,
    );
  }
}

async function pageContainsChallenge(page: Page): Promise<boolean> {
  const [html, title] = await Promise.all([page.content(), page.title()]);
  return isChallengeDocument(html, title);
}

/** One reload can consume a clearance cookie set by a completed JS challenge. */
export async function navigateWithChallengeRecovery(page: Page, nav: NavParams): Promise<void> {
  const options = { waitUntil: nav.waitUntil, timeout: nav.timeoutMs };
  await page.goto(nav.url, options);
  await waitForRenderedContent(page, nav.settleMs);
  if (!(await pageContainsChallenge(page))) return;

  await page.reload(options);
  await waitForRenderedContent(page, nav.settleMs);
  if (await pageContainsChallenge(page)) {
    throw new ReboxHttpError(
      'CHALLENGE_BLOCKED',
      'The upstream site returned an anti-bot challenge that remained after one reload',
      502,
    );
  }
}

export class RenderEngine {
  private browser: Browser | null = null;
  /** Chrome-like UA derived from `browser.version()`; avoids HeadlessChrome default. */
  private chromeLikeUserAgent: string | null = null;
  readonly limiter: Limiter;

  constructor(private readonly cfg: Config) {
    this.limiter = new Limiter(cfg.maxConcurrentRenders);
  }

  async warm(): Promise<void> {
    await this.ensureBrowser();
  }

  async ensureBrowser(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    try {
      this.browser = await chromium.launch({
        headless: true,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          ...CHROMIUM_STEALTH_LAUNCH_ARGS,
        ],
      });
      this.chromeLikeUserAgent = buildChromeLikeUserAgent(this.browser.version());
    } catch (e) {
      throw new ReboxHttpError(
        'BROWSER_CRASH',
        e instanceof Error ? e.message : 'Failed to launch browser',
        502,
      );
    }
    return this.browser;
  }

  async close(): Promise<void> {
    await this.browser?.close().catch(() => {});
    this.browser = null;
    this.chromeLikeUserAgent = null;
  }

  /**
   * Single navigation; optionally capture one screenshot variant before closing the context.
   */
  async capture(nav: NavParams, screenshot: ScreenshotSpec | null): Promise<RenderSnapshot> {
    const browser = await this.ensureBrowser();
    const context = await browser.newContext({
      viewport: { width: nav.viewportW, height: nav.viewportH },
      locale: nav.locale ?? 'en-US',
      userAgent: nav.userAgent ?? this.chromeLikeUserAgent ?? undefined,
    });
    await context.addInitScript(patchNavigatorWebdriver);
    const page = await context.newPage();
    const t0 = Date.now();
    try {
      await navigateWithChallengeRecovery(page, nav);
    } catch (e) {
      await context.close().catch(() => {});
      if (e instanceof ReboxHttpError) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      if (/timeout|Timeout/i.test(msg)) {
        throw new ReboxHttpError('TIMEOUT', msg, 408);
      }
      throw new ReboxHttpError('NAVIGATION_FAILED', msg, 502);
    }
    const navigationMs = Date.now() - t0;

    if (screenshot?.fullPage) {
      await expandNestedScrollRootsForFullPage(page);
    }

    const shouldScrollForShot =
      screenshot?.fullPage &&
      screenshot.scrollFullPage !== false &&
      this.cfg.fullPageScrollMaxMs > 0;
    if (shouldScrollForShot) {
      await scrollPageForLazyContent(page, this.cfg.fullPageScrollMaxMs);
    }

    let html: string;
    try {
      html = await page.content();
    } catch (e) {
      await context.close().catch(() => {});
      throw new ReboxHttpError(
        'NAVIGATION_FAILED',
        e instanceof Error ? e.message : String(e),
        502,
      );
    }

    if (html.length > this.cfg.maxHtmlChars) {
      await context.close().catch(() => {});
      throw new ReboxHttpError('BODY_TOO_LARGE', 'Rendered HTML exceeds limit', 413);
    }

    const title = await page.title();
    const finalUrl = page.url();
    const visibleText = await page.evaluate(() => {
      const b = document.body;
      if (!b) return '';
      return b.innerText.length > 100_000 ? b.innerText.slice(0, 100_000) : b.innerText;
    });
    const screenshots = new Map<string, Buffer>();
    const screenshotMimes = new Map<string, string>();

    if (screenshot) {
      const sk = screenshotCacheKey(screenshot);
      try {
        const { buffer, mimeType } = await this.takeScreenshot(page, screenshot, nav.viewportW, nav.viewportH);
        if (buffer.length > this.cfg.maxScreenshotBytes) {
          await context.close().catch(() => {});
          throw new ReboxHttpError('SCREENSHOT_TOO_LARGE', 'Screenshot exceeds limit', 413);
        }
        screenshots.set(sk, buffer);
        screenshotMimes.set(sk, mimeType);
      } catch (e) {
        await context.close().catch(() => {});
        if (e instanceof ReboxHttpError) throw e;
        throw new ReboxHttpError(
          'NAVIGATION_FAILED',
          e instanceof Error ? e.message : String(e),
          502,
        );
      }
    }

    await context.close().catch(() => {});

    return {
      finalUrl,
      title,
      html,
      visibleText,
      navigationMs,
      createdAt: Date.now(),
      screenshots,
      screenshotMimes,
    };
  }

  private async takeScreenshot(
    page: Page,
    spec: ScreenshotSpec,
    viewportW: number,
    viewportH: number,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const base: Parameters<Page['screenshot']>[0] = {
      fullPage: spec.fullPage,
      timeout: 120_000,
    };

    if (!spec.fullPage && spec.maxHeightPx) {
      const h = Math.min(spec.maxHeightPx, viewportH);
      base.clip = { x: 0, y: 0, width: viewportW, height: h };
    }

    if (spec.format === 'png') {
      const buffer = await page.screenshot({ ...base, type: 'png' });
      return { buffer, mimeType: 'image/png' };
    }

    if (spec.format === 'webp') {
      try {
        const buffer = await page.screenshot({
          ...base,
          type: 'webp' as 'png',
          quality: spec.quality,
        } as Parameters<Page['screenshot']>[0]);
        return { buffer, mimeType: 'image/webp' };
      } catch {
        const buffer = await page.screenshot({ ...base, type: 'png' });
        return { buffer, mimeType: 'image/png' };
      }
    }

    const buffer = await page.screenshot({ ...base, type: 'png' });
    return { buffer, mimeType: 'image/png' };
  }
}

export function getScreenshotMime(snapshot: RenderSnapshot, spec: ScreenshotSpec): string {
  const sk = screenshotCacheKey(spec);
  return snapshot.screenshotMimes.get(sk) ?? 'image/png';
}

export function getScreenshotBuffer(snapshot: RenderSnapshot, spec: ScreenshotSpec): Buffer | undefined {
  return snapshot.screenshots.get(screenshotCacheKey(spec));
}
