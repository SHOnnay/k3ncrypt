import React from 'react';
import { useTheme, ThemeName, ThemePreference, BUGGED_ACCENTS, BUGGED_CURSORS } from '../../theme/ThemeContext';
import './ThemeSwitcher.css';

// Accessible names keep the long descriptive form ("Dark (Slate Dusk)") so assistive tech and older tests still find them.
const CHOICES: Array<{ id: ThemePreference; name: string; label: string }> = [
  { id: 'system', name: 'System', label: 'System (follow this device)' },
  { id: 'paper', name: 'Light', label: 'Light (Paper & Ink)' },
  { id: 'slate', name: 'Dark', label: 'Dark (Slate Dusk)' },
  { id: 'bugged', name: 'Bugged', label: 'Bugged (monospace terminal look)' },
];
const CARDS: Array<{ id: ThemeName; name: string; head: string }> = [
  { id: 'paper', name: 'Light', head: 'Chats' },
  { id: 'slate', name: 'Dark', head: 'Chats' },
  { id: 'bugged', name: 'Bugged', head: 'k3ncrypt_' },
];

export const ThemeSwitcher: React.FC = () => {
  const { theme, themePreference, setTheme, buggedAccent, setBuggedAccent, buggedCursor, setBuggedCursor, buggedDots, setBuggedDots } = useTheme();
  const bugged = theme === 'bugged';
  return (
    <div className={`theme-switcher ${bugged ? 'theme-switcher--bugged' : ''}`}>
      {!bugged && <div className="theme-segmented" role="radiogroup" aria-label="Choose appearance">
        {CHOICES.map((choice) => <button key={choice.id} type="button" role="radio" aria-checked={choice.id === themePreference} aria-label={choice.label} className={choice.id === themePreference ? 'selected' : ''} onClick={() => setTheme(choice.id)}>{choice.name}</button>)}
      </div>}
      {bugged && <div className="bugged-options">
        <div className="bugged-options__group" role="radiogroup" aria-label="Choose appearance">
          <span className="bugged-options__label">Theme</span>
          <div className="theme-cards">{CARDS.map((card) => {
            const selected = themePreference === card.id;
            const long = CHOICES.find((choice) => choice.id === card.id)!.label;
            return <button key={card.id} type="button" role="radio" aria-checked={selected} aria-label={long} className={`theme-card theme-card--${card.id} ${selected ? 'selected' : ''}`} onClick={() => setTheme(card.id)}>
              <span className="theme-card__preview" aria-hidden="true"><b>{card.head}</b><i /><i /><i /></span>
              <span className="theme-card__name" aria-hidden="true"><span>{card.name}</span>{selected && <em>✓</em>}</span>
            </button>;
          })}</div>
          <button type="button" role="radio" aria-checked={themePreference === 'system'} aria-label={CHOICES[0].label} className={`theme-system ${themePreference === 'system' ? 'selected' : ''}`} onClick={() => setTheme('system')}><span aria-hidden="true">{themePreference === 'system' ? '✓' : '›'}</span> Follow the device (System)</button>
        </div>
        <div className="bugged-options__group" role="radiogroup" aria-label="Cursor">
          <span className="bugged-options__label">Cursor</span>
          <div className="bugged-segmented">{BUGGED_CURSORS.map((cursor) => <button key={cursor} type="button" role="radio" aria-checked={cursor === buggedCursor} className={cursor === buggedCursor ? 'selected' : ''} onClick={() => setBuggedCursor(cursor)}>{cursor}<span className={`bugged-cursor-sample bugged-cursor-sample--${cursor}`} aria-hidden="true" /></button>)}</div>
        </div>
        <div className="bugged-options__group" role="radiogroup" aria-label="Accent">
          <span className="bugged-options__label">Accent</span>
          <div className="bugged-swatches">{BUGGED_ACCENTS.map((accent) => <button key={accent} type="button" role="radio" aria-checked={accent === buggedAccent} aria-label={accent} className={`bugged-accent-swatch bugged-accent-swatch--${accent} ${accent === buggedAccent ? 'selected' : ''}`} onClick={() => setBuggedAccent(accent)} />)}</div>
        </div>
        <label className="bugged-options__toggle"><span><strong>Dot-matrix wallpaper</strong><small>A faint grid behind chats and calls</small></span><input type="checkbox" role="switch" checked={buggedDots} onChange={(event) => setBuggedDots(event.target.checked)} /></label>
      </div>}
    </div>
  );
};
