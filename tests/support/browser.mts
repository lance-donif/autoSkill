// Shared browser discovery and Playwright launch helper for tests.
import { chromium, type Browser, type LaunchOptions } from 'playwright-core';
import { chrome, QUIET_CHROME_ARGS } from '../../skills/autoskill/app/autoskill/browser-config.mts';

export function resolveTestBrowser(options: Record<string, unknown> = {}): string | null {
  return chrome(options);
}

export async function launchTestBrowser(options: LaunchOptions = {}): Promise<Browser> {
  const {
    executablePath = resolveTestBrowser() ?? undefined,
    headless = true,
    args = [],
    ...launchOptions
  } = options;
  if (!executablePath) {
    throw new Error('No Chromium executable available for tests (resolveTestBrowser() returned null)');
  }
  return chromium.launch({
    executablePath,
    headless,
    args: [...QUIET_CHROME_ARGS, ...args],
    ...launchOptions,
  });
}
