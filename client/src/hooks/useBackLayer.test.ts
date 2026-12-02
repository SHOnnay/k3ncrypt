/** Back layers against a small fake browser history (pushState / replaceState / async back + popstate). */
type Entry = { state: unknown };
const setup = () => {
  const entries: Entry[] = [{ state: null }];
  let index = 0;
  const listeners: Array<() => void> = [];
  const history = {
    get state() { return entries[index].state; },
    pushState: (state: unknown) => { entries.splice(index + 1); entries.push({ state }); index += 1; },
    replaceState: (state: unknown) => { entries[index] = { state }; },
    back: () => { setTimeout(() => { if (index > 0) { index -= 1; listeners.forEach((listener) => listener()); } }, 0); },
  };
  (global as any).window = { history, location: { href: 'https://app.test/' }, addEventListener: (_: string, listener: () => void) => listeners.push(listener) };
  let module!: typeof import('./useBackLayer');
  jest.isolateModules(() => { module = require('./useBackLayer'); });
  return { module, depth: () => index, entries: () => entries.length, pressBack: () => history.back() };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('back layers', () => {
  afterEach(() => { delete (global as any).window; });

  it('closing one layer and opening another in the same render leaves one entry, not a back-and-forth', async () => {
    const browser = setup();
    const closeContacts = browser.module.openBackLayer(() => undefined);
    expect(browser.depth()).toBe(1);
    closeContacts();
    browser.module.openBackLayer(() => undefined);
    await settle();
    expect(browser.depth()).toBe(1);
    expect(browser.entries()).toBe(2);
  });

  it('a layer closed alone goes back exactly once', async () => {
    const browser = setup();
    const close = browser.module.openBackLayer(() => undefined);
    close();
    await settle();
    expect(browser.depth()).toBe(0);
  });

  it('Back calls the top layer; a handler returning true stays open with a new entry', async () => {
    const browser = setup();
    const calls: string[] = [];
    browser.module.openBackLayer(() => { calls.push('settings'); return true; });
    browser.pressBack();
    await settle();
    expect(calls).toEqual(['settings']);
    expect(browser.depth()).toBe(1);
    browser.pressBack();
    await settle();
    expect(calls).toEqual(['settings', 'settings']);
  });
});
