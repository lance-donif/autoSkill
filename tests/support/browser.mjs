// Shared browser discovery and Playwright launch helper for tests.
import { chromium } from 'playwright-core';
import { chrome, QUIET_CHROME_ARGS } from '../../skills/autoskill/app/autoskill/browser-config.mjs';

export function resolveTestBrowser(options = {}) {
  return chrome(options);
}

export async function launchTestBrowser(options = {}) {
  const {
    executablePath = resolveTestBrowser(),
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
