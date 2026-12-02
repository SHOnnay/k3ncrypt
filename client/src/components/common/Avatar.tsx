import React from 'react';
import './Avatar.css';

interface AvatarProps {
  label: string;
  size?: 'small' | 'medium' | 'large' | 'hero';
  status?: 'online' | 'offline';
}

/** Curated hues (Android avatarHues): each stays readable with white text on Light and Dark. */
const HUES = [214, 172, 146, 32, 8, 338, 268, 236];
/** Bugged initials take one of these inks, chosen by the same name hash. */
const BUGGED_INKS = ['#9BB0FF', '#F2B661', '#5FD4E6', '#C3A6FF', '#8FE3B0', '#F29BA6'];

/** Same hash as Android: h = h * 31 + codePoint, 32-bit. */
export const nameHash = (name: string): number => {
  let h = 0;
  for (const char of name) h = (Math.imul(h, 31) + (char.codePointAt(0) ?? 0)) >>> 0;
  return h;
};
export const avatarHue = (name: string): number => HUES[nameHash(name) % HUES.length];
/** First letter plus the combining marks that belong to it, so Bangla "রিনা" gives "রি". */
export const avatarInitial = (name: string): string => {
  const text = name.trim();
  if (!text) return '?';
  const match = /^(\P{M}\p{M}*)/u.exec(text);
  return (match?.[1] ?? text.slice(0, 1)).toLocaleUpperCase();
};
/** Bugged shows two letters: first letters of two words, else the first two letters. */
export const buggedInitials = (name: string): string => {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length >= 2) return (avatarInitial(words[0]) + avatarInitial(words[1])).toLocaleUpperCase();
  const letters = Array.from(words[0]);
  return (avatarInitial(words[0]) + (letters[1] ?? '')).toLocaleUpperCase();
};

export const Avatar: React.FC<AvatarProps> = ({ label, size = 'medium', status }) => {
  const hue = avatarHue(label);
  const style = { '--avatar-hue': hue, '--avatar-ink': BUGGED_INKS[nameHash(label) % BUGGED_INKS.length] } as React.CSSProperties;
  return (
    <span className={`avatar avatar--${size}`} style={style} aria-hidden="true">
      <span className="avatar__initial">{avatarInitial(label)}</span>
      <span className="avatar__initials">{buggedInitials(label)}</span>
      <svg className="avatar__mark" viewBox="0 0 100 100" focusable="false"><path d="M38 62Q54 46 66 40Q72 56 70 70" /><circle cx="38" cy="62" r="17" /><circle cx="66" cy="40" r="11.5" /><circle cx="70" cy="70" r="8.5" /></svg>
      {status && <i className={`avatar__status avatar__status--${status}`} />}
    </span>
  );
};
