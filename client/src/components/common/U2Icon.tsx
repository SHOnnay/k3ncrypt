import React from 'react';

/**
 * Bugged pixel icons (Android BuggedPixelIcons, owner-approved reference "Bugged pixel icons").
 * Each is a 12 x 12 grid: X = ink, A = accent, W = amber (attention), R = red (end call only).
 * Light and Dark keep the vector icons from /icons; CSS shows one or the other by theme.
 */
const GRIDS: Record<string, string[]> = {
  "chats": ["............", "............", ".XXXXXXXXXX.", ".X........X.", ".X.A..A..AX.", ".X.A..A..AX.", ".X........X.", ".XXXXXXXXXX.", ".XX.........", ".X..........", "............", "............"],
  "contacts": ["............", "....XXXX....", "...X....X...", "...X....X...", "...X....X...", "....XXXX....", "............", "..XXXXXXXX..", ".X........X.", ".X........X.", "............", "............"],
  "calls": ["............", ".XXX........", ".X..X.......", ".X..X.......", ".X.X........", "..X.X.......", "...X.X..XX..", "....X.XX..X.", ".....X....X.", "......XXXXX.", "............", "............"],
  "settings": ["............", "..AA........", "XXAAXXXXXXXX", "..AA........", "............", ".......AA...", "XXXXXXXAAXXX", ".......AA...", "............", "....AA......", "XXXXAAXXXXXX", "....AA......"],
  "search": ["............", "..XXXX......", ".X....X.....", "X......X....", "X..AA..X....", "X..AA..X....", "X......X....", ".X....X.....", "..XXXXXX....", "......XXX...", ".......XXX..", "........XX.."],
  "add": ["............", "............", ".....AA.....", ".....AA.....", ".....AA.....", "..AAAAAAAA..", "..AAAAAAAA..", ".....AA.....", ".....AA.....", ".....AA.....", "............", "............"],
  "send": ["............", "..X.........", "..XXX.......", "..X.XXX.....", "..X...XXX...", "..XAA...XXX.", "..X...XXX...", "..X.XXX.....", "..XXX.......", "..X.........", "............", "............"],
  "voice": ["............", "....XXXX....", "....X..X....", "....X..X....", "....X..X....", "..X.XXXX.X..", "..X......X..", "...XXXXXX...", ".....XX.....", ".....XX.....", "...XXXXXX...", "............"],
  "attach": ["............", "......XXX...", ".....X...X..", ".....X.X.X..", "....X.X..X..", "....X.X.X...", "...X.X..X...", "...X.X.X....", "...X...X....", "....XXX.....", "............", "............"],
  "video": ["............", "............", "XXXXXXXX....", "X......X..X.", "X.AA...X.XX.", "X.AA...XXXX.", "X......XXXX.", "X......X.XX.", "X......X..X.", "XXXXXXXX....", "............", "............"],
  "locked": ["............", "....XXXX....", "...X....X...", "...X....X...", "...X....X...", "..XXXXXXXX..", "..X......X..", "..X..AA..X..", "..X..AA..X..", "..X......X..", "..XXXXXXXX..", "............"],
  "delivered": ["............", "............", "..........XX", ".........XX.", "........XX..", "XX.....XX...", ".XX...XX....", "..XX.XX.....", "...XXX......", "....X.......", "............", "............"],
  "back": ["............", ".......XX...", "......XX....", ".....XX.....", "....XX......", "...XX.......", "...XX.......", "....XX......", ".....XX.....", "......XX....", ".......XX...", "............"],
  "more": ["............", ".....XX.....", ".....XX.....", "............", "............", ".....AA.....", ".....AA.....", "............", "............", ".....XX.....", ".....XX.....", "............"],
  "close": ["............", ".XX......XX.", "..XX....XX..", "...XX..XX...", "....XXXX....", ".....XX.....", "....XXXX....", "...XX..XX...", "..XX....XX..", ".XX......XX.", "............", "............"],
  "end call": ["............", "............", "............", "...RRRRRR...", ".RR......RR.", "R..........R", "RRR......RRR", "RRR......RRR", "............", "............", "............", "............"],
  "mute": ["A...........", ".A..XXXX....", "..A.X..X....", "...AX..X....", "....A..X....", "..X.XA.X.X..", "..X...A..X..", "...XXXXA....", ".....XX.A...", ".....XX..A..", "...XXXXXX.A.", "...........A"],
  "loudspeaker": ["............", "......X.....", ".....XX..A..", "....X.X...A.", "XXXX..X.A..A", "X.....X..A.A", "X.....X..A.A", "XXXX..X.A..A", "....X.X...A.", ".....XX..A..", "......X.....", "............"],
  "bluetooth": ["............", ".....X......", ".....XX.....", "..X..X.X....", "...X.X..X...", "....XX.X....", ".....XX.....", "....XX.X....", "...X.X..X...", "..X..X.X....", ".....XX.....", ".....X......"],
  "camera": ["............", "....XXXX....", "XXXX....XXXX", "X..........X", "X...AAAA...X", "X..A....A..X", "X..A....A..X", "X...AAAA...X", "X..........X", "XXXXXXXXXXXX", "............", "............"],
  "notifications": ["............", ".....XX.....", "....XXXX....", "...X....X...", "...X....X...", "...X....X...", "..X......X..", "..X......X..", ".XXXXXXXXXX.", "............", ".....AA.....", "............"],
  "invite": ["XXXX....XXXX", "X..X....X..X", "X..X.X..X..X", "XXXX.X..XXXX", "......XX....", ".X.XX....X..", "..X..XX.X.X.", "............", "XXXX..X.X.X.", "X..X.X..XX..", "X..X...X..X.", "XXXX..XA.XXA"],
  "not checked": ["............", ".....WW.....", ".....WW.....", "....W..W....", "....W..W....", "...W.WW.W...", "...W.WW.W...", "..W..WW..W..", "..W......W..", ".W...WW...W.", ".WWWWWWWWWW.", "............"],
  "backup": ["............", "XXXXXXXXXXXX", "X..........X", "XXXXXXXXXXXX", ".X........X.", ".X..AAAA..X.", ".X........X.", ".X........X.", ".X........X.", ".XXXXXXXXXX.", "............", "............"],
};

export type U2IconName = keyof typeof GRIDS | 'logo' | 'chevron' | 'check' | 'check2' | 'file' | 'download' | 'bell' | 'qr' | 'link' | 'person add' | 'shield';

/** Vector file for each name; names without a pixel grid keep the vector in every theme. */
const VECTOR: Record<string, string> = {
  chats: 'chat', contacts: 'contacts', calls: 'call', settings: 'settings', search: 'search', add: 'plus', send: 'send', voice: 'mic',
  attach: 'clip', video: 'video', locked: 'securechat', delivered: 'check2', back: 'back', more: 'more', close: 'close',
  'end call': 'endcall', mute: 'mute', notifications: 'bell', invite: 'userplus', camera: 'video', loudspeaker: 'speaker', bluetooth: 'signal',
  'not checked': 'warn', backup: 'storage', logo: 'logo', chevron: 'chev', check: 'check1', check2: 'check2', file: 'file', download: 'download', bell: 'bell',
  qr: 'qr', link: 'clip', 'person add': 'userplus', shield: 'shield',
};

const CLASS_FOR: Record<string, string> = { X: 'u2-px--ink', A: 'u2-px--accent', W: 'u2-px--warn', R: 'u2-px--red' };

const pathsFor = (rows: string[]): Array<[string, string]> => {
  const byClass = new Map<string, string>();
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const cell = row[x];
      if (cell === '.') { x += 1; continue; }
      let end = x;
      while (end + 1 < row.length && row[end + 1] === cell) end += 1;
      byClass.set(CLASS_FOR[cell], `${byClass.get(CLASS_FOR[cell]) ?? ''}M${x} ${y}h${end - x + 1}v1h-${end - x + 1}z`);
      x = end + 1;
    }
  });
  return [...byClass.entries()];
};
const PATHS: Record<string, Array<[string, string]>> = Object.fromEntries(Object.entries(GRIDS).map(([name, rows]) => [name, pathsFor(rows)]));

export const U2Icon: React.FC<{ name: U2IconName; size?: number; title?: string; className?: string }> = ({ name, size = 18, title, className = '' }) => {
  const file = VECTOR[name];
  const pixel = PATHS[name];
  const a11y = title ? { role: 'img' as const, 'aria-label': title } : { 'aria-hidden': true as const };
  return <span className={`u2-icon ${pixel ? 'u2-icon--has-pixel' : ''} ${className}`} style={{ width: size, height: size }} {...a11y}>
    {file && <span className="u2-icon__vector approved-icon" style={{ maskImage: `url(/icons/${file}.svg)`, WebkitMaskImage: `url(/icons/${file}.svg)` }} />}
    {pixel && <svg className="u2-icon__pixel" viewBox="0 0 12 12" shapeRendering="crispEdges" focusable="false">{pixel.map(([cls, d]) => <path key={cls} className={cls} d={d} />)}</svg>}
  </span>;
};
