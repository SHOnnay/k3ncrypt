import React, { createContext, ReactNode, useContext, useEffect, useMemo, useState } from 'react';

/** Internal ids stay stable for stored preferences: paper = Light, slate = Dark, bugged = Bugged. */
export type ThemeName = 'paper' | 'slate' | 'bugged';
export type BuggedAccent = 'cobalt' | 'amber' | 'cyan';
export type BuggedCursor = 'block' | 'line' | 'underscore';

export const THEME_LABEL: Record<ThemeName, string> = { paper: 'Light', slate: 'Dark', bugged: 'Bugged' };
export const BUGGED_ACCENTS: BuggedAccent[] = ['cobalt', 'amber', 'cyan'];
export const BUGGED_CURSORS: BuggedCursor[] = ['block', 'line', 'underscore'];

export type ThemePreference = ThemeName | 'system';

interface ThemeContextValue {
  /** The theme in effect (System resolves to Light or Dark). */
  theme: ThemeName;
  /** What the person picked; 'system' follows the browser's colour scheme. */
  themePreference: ThemePreference;
  setTheme: (theme: ThemePreference) => void;
  buggedAccent: BuggedAccent;
  setBuggedAccent: (accent: BuggedAccent) => void;
  buggedCursor: BuggedCursor;
  setBuggedCursor: (cursor: BuggedCursor) => void;
  buggedDots: boolean;
  setBuggedDots: (on: boolean) => void;
}

const THEME_PREFERENCE_KEY = 'k3ncrypt-ui-theme';
const ACCENT_KEY = 'k3ncrypt-ui-bugged-accent';
const CURSOR_KEY = 'k3ncrypt-ui-bugged-cursor';
const DOTS_KEY = 'k3ncrypt-ui-bugged-dots';
const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

const read = (key: string): string | null => {
  try { return typeof window === 'undefined' ? null : window.localStorage.getItem(key); } catch { return null; }
};
const write = (key: string, value: string): void => {
  try { window.localStorage.setItem(key, value); } catch { /* preference is optional */ }
};
const pick = <T extends string>(value: string | null, allowed: readonly T[], fallback: T): T => (allowed as readonly string[]).includes(value ?? '') ? value as T : fallback;

/** Owner-direction default, not yet confirmed: flip this one constant to change what a first run uses. */
export const DEFAULT_THEME_PREFERENCE: ThemePreference = 'system';
const readThemePreference = (): ThemePreference => pick(read(THEME_PREFERENCE_KEY), ['paper', 'slate', 'bugged', 'system'] as const, DEFAULT_THEME_PREFERENCE);
const prefersDark = (): boolean => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
const THEME_COLOR: Record<ThemeName, string> = { paper: '#eee9df', slate: '#171b21', bugged: '#0a1220' };

export const ThemeProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [themePreference, setTheme] = useState<ThemePreference>(readThemePreference);
  const [systemDark, setSystemDark] = useState<boolean>(prefersDark);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setSystemDark(query.matches);
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);
  const theme: ThemeName = themePreference === 'system' ? (systemDark ? 'slate' : 'paper') : themePreference;
  const [buggedAccent, setBuggedAccent] = useState<BuggedAccent>(() => pick(read(ACCENT_KEY), BUGGED_ACCENTS, 'cobalt'));
  const [buggedCursor, setBuggedCursor] = useState<BuggedCursor>(() => pick(read(CURSOR_KEY), BUGGED_CURSORS, 'block'));
  const [buggedDots, setBuggedDots] = useState<boolean>(() => read(DOTS_KEY) !== 'off');

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.dataset.buggedAccent = buggedAccent;
    root.dataset.buggedCursor = buggedCursor;
    root.dataset.buggedDots = buggedDots ? 'on' : 'off';
    root.style.colorScheme = theme === 'paper' ? 'light' : 'dark';
    write(THEME_PREFERENCE_KEY, themePreference);
    write(ACCENT_KEY, buggedAccent);
    write(CURSOR_KEY, buggedCursor);
    write(DOTS_KEY, buggedDots ? 'on' : 'off');
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLOR[theme]);
  }, [theme, themePreference, buggedAccent, buggedCursor, buggedDots]);

  const value = useMemo(() => ({ theme, themePreference, setTheme, buggedAccent, setBuggedAccent, buggedCursor, setBuggedCursor, buggedDots, setBuggedDots }), [theme, themePreference, buggedAccent, buggedCursor, buggedDots]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};

export const useTheme = (): ThemeContextValue => {
  const context = useContext(ThemeContext);
  if (!context) throw new Error('useTheme must be used within ThemeProvider');
  return context;
};
