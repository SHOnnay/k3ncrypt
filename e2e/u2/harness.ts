import { expect, type Page } from '@playwright/test';
import { resolve } from 'node:path';
import { fsUrl } from '../fsUrl';

export type Theme = 'paper' | 'slate' | 'bugged';
export const THEMES: Array<{ id: Theme; label: string }> = [{ id: 'paper', label: 'light' }, { id: 'slate', label: 'dark' }, { id: 'bugged', label: 'bugged' }];

const NOW = new Date('2026-12-02T21:30:00Z');
const at = (hours: number, minutes: number, daysAgo = 0) => new Date(Date.UTC(2026, 11, 2 - daysAgo, hours, minutes)).toISOString();

/** Fixture conversations: same people and lines as the Android goldens. */
export const ROOMS = {
  mira: '11111111-1111-4111-8111-111111111111',
  dad: '22222222-2222-4222-8222-222222222222',
  reyna: '33333333-3333-4333-8333-333333333333',
};
const descriptor = (roomId: string, label: string, updatedAt: number) => ({ version: 1, relationship: 'accepted', roomId, controlCapability: 'x', remoteAddress: `addr-${label}`, bootstrapState: 'ESTABLISHED', label, updatedAt });

export const baseState = () => ({
  channelHash: ROOMS.mira,
  plaintextSession: { isCurrent: () => true },
  accountState: 'ready', sessionHealth: 'healthy', protocolMode: 'modern', syncStatus: 'ready', isConnected: true,
  contactIdentity: { verification: 'verified', changeStatus: 'unchanged', identityId: 'id-mira', contactId: 'addr-Mira' },
  conversations: [descriptor(ROOMS.mira, 'Mira', 3), descriptor(ROOMS.dad, 'Dad', 2), descriptor(ROOMS.reyna, 'Reyna', 1)],
  savedContactVerification: { [ROOMS.mira]: 'verified', [ROOMS.dad]: 'verified', [ROOMS.reyna]: 'unverified' },
  unavailableConversations: [], callHistory: [], unreadCounts: { [ROOMS.mira]: 2, [ROOMS.dad]: 1 }, mutedChats: [ROOMS.reyna], muteTimes: { [ROOMS.reyna]: null },
  // Gap 1: saved last events (the vault's chat-list record) for the chats that are not open.
  chatList: {
    [ROOMS.dad]: { kind: 'text', preview: 'Dinner at 7? I will bring the dessert', at: Date.parse(at(20, 15)), outgoing: false },
    [ROOMS.reyna]: { kind: 'text', preview: 'Thanks, got it', at: Date.parse(at(18, 40, 1)), outgoing: true, delivery: 'sent' },
  },
  profileDisplayName: 'Sam', privacyPreferences: { blurSensitiveContent: false, notifyPreviews: false },
  permissionStatus: { microphone: 'prompt', camera: 'prompt' }, callLifecycleState: 'idle', callActive: false,
  messages: [
    { id: 'm1', sender: 'Mira', text: 'Sending it over now, encrypted, obviously 🙂', type: 'received', timestamp: at(9, 2) },
    { id: 'm2', sender: 'Sam', text: 'Perfect, thank you 🙌', type: 'sent', timestamp: at(9, 4), delivery: 'accepted', relayAccepted: true },
  ],
});
export type U2State = ReturnType<typeof baseState> & Record<string, unknown>;

export async function openHarness(page: Page, theme: Theme, state: Partial<U2State> = {}, extra: Record<string, string> = {}, options: { ticking?: boolean } = {}): Promise<void> {
  // ticking: fake timers so a test can advance the call timer; otherwise only the date is fixed.
  if (options.ticking) await page.clock.install({ time: NOW }); else await page.clock.setFixedTime(NOW);
  await page.addInitScript(({ theme, state }) => {
    const w = window as any;
    try { localStorage.setItem('k3ncrypt-ui-theme', theme); } catch { /* none */ }
    const listeners = new Set<() => void>();
    const reviveDates = (s: any) => { if (s.messages) s.messages = s.messages.map((m: any) => ({ ...m, timestamp: new Date(m.timestamp) })); if (s.callHistory) s.callHistory = s.callHistory.map((e: any) => ({ ...e, timestamp: new Date(e.timestamp) })); return s; };
    let snapshot: any = reviveDates({ ...state });
    snapshot.plaintextSession = { isCurrent: () => true };
    w.__u2 = { state: () => snapshot, subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
      update: (next: any) => { snapshot = { ...snapshot, ...reviveDates({ ...next }) }; listeners.forEach(fn => fn()); }, calls: [] as string[], args: [] as unknown[] };
  }, { theme, state: { ...baseState(), ...state } });
  await page.route('**/src/context/ChatContext.tsx*', route => route.fulfill({ contentType: 'text/javascript', body: `
    const verbs = /^(set|start|open|answer|refresh|send|retry|delete|accept|decline|end|toggle|create|join|initialize|lock|unlock|cancel|clear|mark|archive|restore|remove|write|save|update|approve|reject|revoke|enroll|check|verify|unverify|report|reset|record|request|confirm|prepare|restore|dismiss)([A-Z]|$)/;
    export const useChat = () => new Proxy({}, { get: (_t, key) => { const s = window.__u2.state(); if (key in s) return s[key]; if (key === 'readRoomHistory') return async (roomId) => (s.histories?.[roomId] ?? []).map((m) => ({ ...m, timestamp: new Date(m.timestamp) })); if (typeof key === 'string' && verbs.test(key)) return async (...args) => { window.__u2.calls.push(key); window.__u2.args.push([key, args]); }; return undefined; }, has: () => true });
    export const ChatProvider = ({children}) => children;
  `}));
  await page.route('**/src/context/FileContext.tsx*', route => route.fulfill({ contentType: 'text/javascript', body: `
    import {PreviewResources} from '/src/product/previewResources.ts';
    const previews = new PreviewResources();
    const files = { previews, transfer: { phase: 'Idle', bytes: 0, total: 0 }, sendWaiting: false, queued: [], sendFile: async () => {}, retry: async () => {}, cancel: () => {}, receive: async () => undefined };
    export const useFiles = () => files;
    export const FileProvider = ({children}) => children;
  `}));
  await page.route('**/src/context/MediaContext.tsx*', route => route.fulfill({ contentType: 'text/javascript', body: 'export const useMedia=()=>({receive:async()=>undefined}); export const MediaProvider=({children})=>children;' }));
  const path = resolve('e2e/fixtures/u2-harness.tsx');
  await page.route('**/__u2', route => route.fulfill({ contentType: 'text/html', body: `<html><head><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#000"></head><body><div id="app"></div><script type="module">import RefreshRuntime from "/@react-refresh"; RefreshRuntime.injectIntoGlobalHook(window); window.$RefreshReg$ = () => {}; window.$RefreshSig$ = () => type => type; window.__vite_plugin_react_preamble_installed__ = true;</script><script type="module" src="/@vite/client"></script><script type="module" src="${fsUrl(path)}"></script></body></html>` }));
  const query = new URLSearchParams(extra).toString();
  await page.goto(`/__u2${query ? `?${query}` : ''}`);
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
  await page.evaluate(() => document.fonts.ready);
}
