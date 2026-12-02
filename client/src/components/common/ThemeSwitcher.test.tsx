import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ThemeSwitcher } from './ThemeSwitcher';
const mockTheme = jest.fn();
jest.mock('../../theme/ThemeContext', () => ({
  useTheme: () => mockTheme(),
  BUGGED_ACCENTS: ['cobalt', 'amber', 'cyan'],
  BUGGED_CURSORS: ['block', 'line', 'underscore'],
}));
jest.mock('./ThemeSwitcher.css', () => ({}));
const noop = () => undefined;
const base = { setTheme: noop, buggedAccent: 'cobalt', setBuggedAccent: noop, buggedCursor: 'block', setBuggedCursor: noop, buggedDots: true, setBuggedDots: noop };

it('offers System, Light, Dark and Bugged as one radio group on Light and Dark', () => {
  mockTheme.mockReturnValue({ ...base, theme: 'paper', themePreference: 'paper' });
  const markup = renderToStaticMarkup(createElement(ThemeSwitcher));
  for (const name of ['System (follow this device)', 'Light (Paper &amp; Ink)', 'Dark (Slate Dusk)', 'Bugged (monospace terminal look)']) expect(markup).toContain(`aria-label="${name}"`);
  expect(markup).toContain('aria-checked="true" aria-label="Light (Paper &amp; Ink)"');
  expect(markup).not.toContain('Cursor');
});

it('shows cursor, accent and dot-matrix choices only while Bugged is on', () => {
  mockTheme.mockReturnValue({ ...base, theme: 'bugged', themePreference: 'bugged' });
  const markup = renderToStaticMarkup(createElement(ThemeSwitcher));
  for (const label of ['block', 'line', 'underscore', 'cobalt', 'amber', 'cyan', 'Dot-matrix wallpaper']) expect(markup).toContain(label);
  expect(markup).toContain('aria-checked="true" aria-label="Bugged (monospace terminal look)"');
});

it('keeps System selected when the device colour scheme decides the theme', () => {
  mockTheme.mockReturnValue({ ...base, theme: 'slate', themePreference: 'system' });
  expect(renderToStaticMarkup(createElement(ThemeSwitcher))).toContain('aria-checked="true" aria-label="System (follow this device)"');
});
