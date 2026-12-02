import { useEffect, useRef } from 'react';

/**
 * Browser / phone Back goes up one level. Each open layer (a chat, a section, Settings) keeps one history
 * entry while it is open; Back closes the top layer. No URL change, so invitation fragments are untouched.
 * A handler may return true to say "I went up a level inside myself and I am still open".
 */
type Layer = { id: symbol; onBack: () => boolean | void };
const stack: Layer[] = [];
let suppress = 0;
let listening = false;
let lastHref = typeof window === 'undefined' ? '' : window.location.href;

/** Entries of layers closed in this render that have not been popped yet. */
let pendingBack = 0;

const push = (layer: Layer): void => {
  stack.push(layer);
  // One layer closed and another opened in the same render (Contacts → Invite someone): reuse the entry
  // instead of going back and forward, which raced and could walk Back off the app.
  if (pendingBack > 0) { pendingBack -= 1; window.history.replaceState({ k3ncryptBack: stack.length }, '', window.location.href); return; }
  window.history.pushState({ k3ncryptBack: stack.length }, '', window.location.href);
};

const flushBack = (): void => {
  while (pendingBack > 0) { pendingBack -= 1; suppress += 1; window.history.back(); }
};

const onPop = (): void => {
  // A change that only moves the URL fragment is not a Back out of a layer (our entries all share one URL).
  const previous = lastHref;
  lastHref = window.location.href;
  if (previous !== lastHref && window.history.state?.k3ncryptBack === undefined) return;
  if (suppress > 0) { suppress -= 1; return; }
  const top = stack.pop();
  if (!top) return;
  if (top.onBack() === true) push(top);
};

/** Opens one layer: one history entry while open. Returns the close function for a layer closed from the screen itself. */
export const openBackLayer = (onBack: () => boolean | void): (() => void) => {
  if (!listening) { window.addEventListener('popstate', onPop); listening = true; }
  const layer: Layer = { id: Symbol('back-layer'), onBack };
  push(layer);
  return () => {
    const at = stack.indexOf(layer);
    if (at === -1) return; // already closed by Back
    stack.splice(at, 1);
    // Closed from the screen itself: drop its entry when it is the newest one, so Back does not need an extra press.
    if (at === stack.length) { pendingBack += 1; queueMicrotask(flushBack); }
  };
};

export const useBackLayer = (active: boolean, onBack: () => boolean | void): void => {
  const handler = useRef(onBack);
  handler.current = onBack;
  useEffect(() => {
    if (!active || typeof window === 'undefined') return undefined;
    return openBackLayer(() => handler.current());
  }, [active]);
};
