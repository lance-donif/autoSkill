// Warm headless Chromium browser pool management for PlaywrightDriver.
import type { Browser } from 'playwright-core';
import * as browserTemp from '../browser-temp.mts';
import type { ActiveHandleLike } from './playwright-driver-dom.mts';

export interface WarmBrowserSlot {
  browser: Browser;
  tempFolder: string | null;
  executablePath: string;
  handles: ActiveHandleLike[];
  busy: boolean;
  lastUsed: number;
}

const MAX_WARM_BROWSERS = 6;
const WARM_BROWSER_IDLE_MS = 45_000;
let warmPoolEnabled = process.env.AUTOSKILL_WARM_BROWSER_POOL !== '0';
const warmHeadlessSlots: WarmBrowserSlot[] = [];
let warmReapTimer: ReturnType<typeof setTimeout> | null = null;
let warmPoolExitHooked = false;

interface ProcessWithActiveHandles {
  _getActiveHandles?: () => ActiveHandleLike[];
}

export function getActiveHandles(): ActiveHandleLike[] | null {
  const proc = process as unknown as ProcessWithActiveHandles;
  return typeof proc._getActiveHandles === 'function' ? proc._getActiveHandles() : null;
}

export function isWarmPoolEnabled(): boolean {
  return warmPoolEnabled;
}

export function setSlotHandlesRef(slot: WarmBrowserSlot | null, shouldRef: boolean): void {
  if (!Array.isArray(slot?.handles)) return;
  for (const h of slot.handles) {
    try {
      if (shouldRef) h.ref?.();
      else {
        h.unref?.();
      }
    } catch { /* ignore handle errors */ }
  }
}

export function releaseWarmSlot(slot: WarmBrowserSlot): void {
  const idx = warmHeadlessSlots.indexOf(slot);
  if (idx >= 0) warmHeadlessSlots.splice(idx, 1);
  if (slot.tempFolder) {
    const folder = slot.tempFolder;
    slot.tempFolder = null;
    browserTemp.release(folder);
  }
}

export function ensureWarmPoolExitHooks(): void {
  if (warmPoolExitHooked) return;
  warmPoolExitHooked = true;
  process.on('beforeExit', () => {
    if (warmHeadlessSlots.some((s) => !s.busy)) {
      void closeWarmBrowserPool();
    }
  });
  process.once('exit', () => {
    for (const slot of warmHeadlessSlots.splice(0, warmHeadlessSlots.length)) {
      if (slot.tempFolder) {
        const folder = slot.tempFolder;
        slot.tempFolder = null;
        browserTemp.release(folder);
      }
    }
  });
}

export function scheduleWarmPoolReap(): void {
  if (warmReapTimer) {
    clearTimeout(warmReapTimer);
    warmReapTimer = null;
  }
  if (!warmHeadlessSlots.some((s) => !s.busy)) return;
  warmReapTimer = setTimeout(() => {
    warmReapTimer = null;
    const cutoff = Date.now() - WARM_BROWSER_IDLE_MS;
    for (let i = warmHeadlessSlots.length - 1; i >= 0; i -= 1) {
      const slot = warmHeadlessSlots[i];
      if (!slot) continue;
      if (!slot.busy && (slot.lastUsed <= cutoff || !slot.browser?.isConnected?.())) {
        setSlotHandlesRef(slot, true);
        releaseWarmSlot(slot);
        slot.browser?.close?.().catch(() => { /* ignore */ });
      }
    }
    if (warmHeadlessSlots.some((s) => !s.busy)) scheduleWarmPoolReap();
  }, 15_000);
  warmReapTimer.unref?.();
}

export function acquireWarmBrowserSlot(exePath: string): WarmBrowserSlot | null {
  for (let i = warmHeadlessSlots.length - 1; i >= 0; i -= 1) {
    const slot = warmHeadlessSlots[i];
    if (!slot) continue;
    if (!slot.browser?.isConnected?.()) {
      warmHeadlessSlots.splice(i, 1);
      if (slot.tempFolder) browserTemp.release(slot.tempFolder);
      continue;
    }
    if (!slot.busy && slot.executablePath === exePath) {
      slot.busy = true;
      slot.lastUsed = Date.now();
      setSlotHandlesRef(slot, true);
      return slot;
    }
  }
  return null;
}

export function tryStoreWarmBrowserSlot(
  browser: Browser,
  tempFolder: string | null,
  exePath: string,
  beforeHandles: Set<ActiveHandleLike> | null,
): WarmBrowserSlot | null {
  if (warmHeadlessSlots.length >= MAX_WARM_BROWSERS) return null;
  ensureWarmPoolExitHooks();
  const currentHandles = getActiveHandles();
  const ownedHandles = beforeHandles && currentHandles
    ? currentHandles.filter((h) => !beforeHandles.has(h) && typeof h?.unref === 'function')
    : [];
  const slot: WarmBrowserSlot = {
    browser,
    tempFolder,
    executablePath: exePath,
    handles: ownedHandles,
    busy: true,
    lastUsed: Date.now(),
  };
  warmHeadlessSlots.push(slot);
  browser.on?.('disconnected', () => {
    releaseWarmSlot(slot);
    scheduleWarmPoolReap();
  });
  return slot;
}

export function returnWarmBrowserSlot(slot: WarmBrowserSlot): void {
  if (slot.browser?.isConnected?.()) {
    slot.busy = false;
    slot.lastUsed = Date.now();
    setSlotHandlesRef(slot, false);
    scheduleWarmPoolReap();
  } else {
    releaseWarmSlot(slot);
  }
}

export function setWarmBrowserPoolEnabled(enabled: boolean): void {
  warmPoolEnabled = Boolean(enabled);
}

export async function closeWarmBrowserPool(): Promise<void> {
  if (warmReapTimer) {
    clearTimeout(warmReapTimer);
    warmReapTimer = null;
  }
  const draining = warmHeadlessSlots.splice(0, warmHeadlessSlots.length);
  await Promise.all(
    draining.map(async (slot) => {
      slot.busy = true;
      setSlotHandlesRef(slot, true);
      await slot.browser?.close?.().catch(() => { /* ignore */ });
      if (slot.tempFolder) {
        const folder = slot.tempFolder;
        slot.tempFolder = null;
        browserTemp.release(folder);
      }
    }),
  );
}
