import { MessageSearchIndex, groupedSearch, matchName, searchableText, type SearchableMessage } from './messageSearch';
import { cleanLine, foldText, snippetAround } from './searchText';

const T = Date.UTC(2026, 11, 2, 21, 0);
const msg = (id: string, text: string, extra: Partial<SearchableMessage> = {}): SearchableMessage => ({ id, sender: 'Mira', text, type: 'received', timestamp: new Date(T), ...extra });
const marked = (text: string, ranges: ReadonlyArray<readonly [number, number]>): string => {
  let out = ''; let from = 0;
  for (const [start, end] of ranges) { out += `${text.slice(from, start)}[${text.slice(start, end)}]`; from = end; }
  return out + text.slice(from);
};

describe('search text folding', () => {
  it('ignores case and Latin accents, keeps Bangla and emoji as written', () => {
    expect(foldText('JOSÉ Ñandú')).toBe('jose nandu');
    expect(foldText('রিনা')).toBe('রিনা');
    expect(foldText('Hi 👋🏽')).toBe('hi 👋🏽');
  });
  it('strips bidi overrides, isolates and control characters but keeps ZWJ/ZWNJ', () => {
    expect(cleanLine('a\u202Eevil\u202C b\u2066c\u2069\nd\te\u0007')).toBe('aevil bc d e');
    expect(cleanLine('👨\u200D👩\u200D👧 ক্\u200Cষ')).toBe('👨\u200D👩\u200D👧 ক্\u200Cষ');
  });
});

describe('message index', () => {
  it('matches message text case- and accent-insensitively and highlights the original characters', () => {
    const index = new MessageSearchIndex();
    index.setRoom('r1', [msg('a', 'The Café contract is ready')]);
    const result = index.search('cafe');
    expect(result.total).toBe(1);
    expect(marked(result.hits[0].snippet, result.hits[0].ranges)).toBe('The [Café] contract is ready');
  });

  it('finds Bangla and emoji text', () => {
    const index = new MessageSearchIndex();
    index.setRoom('r1', [msg('a', 'আজ রাতে খাবার? 🍲 বাসায় এসো'), msg('b', 'family 👨\u200D👩\u200D👧 dinner')]);
    const bangla = index.search('খাবার');
    expect(bangla.total).toBe(1);
    expect(marked(bangla.hits[0].snippet, bangla.hits[0].ranges)).toContain('[খাবার]');
    const emoji = index.search('👨\u200D👩\u200D👧');
    expect(emoji.total).toBe(1);
    expect(marked(emoji.hits[0].snippet, emoji.hits[0].ranges)).toBe('family [👨\u200D👩\u200D👧] dinner');
  });

  it('cuts a ~40 character snippet around the match with ellipses and shifted ranges', () => {
    const index = new MessageSearchIndex();
    const long = 'We talked for a long while about many things and then the contract arrived late in the evening after dinner was over';
    index.setRoom('r1', [msg('a', long)]);
    const hit = index.search('contract').hits[0];
    expect(hit.snippet.startsWith('…')).toBe(true);
    expect(hit.snippet.endsWith('…')).toBe(true);
    expect(hit.snippet.length).toBeLessThanOrEqual(44);
    expect(hit.snippet.slice(hit.ranges[0][0], hit.ranges[0][1])).toBe('contract');
  });

  it('never cuts inside an emoji sequence or a Bangla vowel sign', () => {
    const text = `${'👨\u200D👩\u200D👧'.repeat(12)} key ${'কি'.repeat(20)}`;
    const ranges = [[text.indexOf('key'), text.indexOf('key') + 3] as const];
    const { text: snippet } = snippetAround(text, ranges, 20);
    const body = snippet.replace(/^…|…$/g, '');
    expect(body.startsWith('\u200D')).toBe(false);
    expect(/^[া-ৌ\udc00-\udfff]/u.test(body)).toBe(false);
    expect(/[\ud800-\udbff\u200D]$/.test(body)).toBe(false);
  });

  it('never shows a raw k3ncrypt- payload: file, media, call and protected-only messages are skipped, inline ones are masked', () => {
    expect(searchableText(msg('f', 'k3ncrypt-file-v1:abcdef'))).toBeUndefined();
    expect(searchableText(msg('m', 'photo', { media: { kind: 'image' } }))).toBeUndefined();
    expect(searchableText(msg('c', 'Missed call', { callEvent: { mode: 'audio' } }))).toBeUndefined();
    expect(searchableText(msg('p', 'k3ncrypt-profile:{"name":"x"}'))).toBeUndefined();
    const index = new MessageSearchIndex();
    index.setRoom('r1', [msg('a', 'see k3ncrypt-file-v1:secretref here')]);
    const hit = index.search('see').hits[0];
    expect(hit.snippet).toBe('see Protected file here');
    expect(hit.snippet).not.toContain('k3ncrypt-');
    // A query never matches inside the placeholder or the hidden reference.
    expect(index.search('protected').total).toBe(0);
    expect(index.search('secretref').total).toBe(0);
    expect(index.search('k3ncrypt').total).toBe(0);
  });

  it('masks an inline reference to its end, including a JSON body with spaces', () => {
    const safe = searchableText(msg('j', 'before k3ncrypt-profile:{"name": "Secret Name", "x": [1, 2]} after'));
    expect(safe?.text).toBe('before Protected message after');
    expect(searchableText(msg('q', 'a k3ncrypt-file-v1:{"n": "a \\" b"} z'))?.text).toBe('a Protected file z');
    const index = new MessageSearchIndex();
    index.setRoom('r1', [msg('j', 'before k3ncrypt-profile:{"name": "Secret Name"} after')]);
    expect(index.search('secret').total).toBe(0);
    expect(index.search('after').total).toBe(1);
  });

  it('strips bidi and control characters from snippets', () => {
    const index = new MessageSearchIndex();
    index.setRoom('r1', [msg('a', 'pay \u202Eexe.txt\u202C now\nplease')]);
    const hit = index.search('pay').hits[0];
    expect(hit.snippet).toBe('pay exe.txt now please');
  });

  it('orders hits newest first, counts every match and respects the limit', () => {
    const index = new MessageSearchIndex();
    index.setRoom('r1', [msg('old', 'tea?', { timestamp: new Date(T - 60_000) }), msg('new', 'tea now', { timestamp: new Date(T) })]);
    index.setRoom('r2', [msg('mid', 'Tea', { timestamp: new Date(T - 30_000).toISOString() })]);
    const result = index.search('tea', { limit: 2 });
    expect(result.total).toBe(3);
    expect(result.hits.map((hit) => hit.messageId)).toEqual(['new', 'mid']);
  });

  it('forgets everything on clear (lock)', () => {
    const index = new MessageSearchIndex();
    index.setRoom('r1', [msg('a', 'contract')]);
    expect(index.search('contract').total).toBe(1);
    index.clear();
    expect(index.messageCount).toBe(0);
    expect(index.roomIds()).toEqual([]);
    expect(index.search('contract').total).toBe(0);
  });

  it('returns no results for an empty or whitespace query', () => {
    const index = new MessageSearchIndex();
    index.setRoom('r1', [msg('a', 'anything')]);
    expect(index.search('   ').total).toBe(0);
  });

  it('searches about 10,000 messages within 200 ms', () => {
    const words = ['dinner', 'contract', 'school', 'pickup', 'রাতে', 'খাবার', 'medicine', 'call me', '🙂', 'tomorrow', 'Café', 'bus'];
    const rooms = Array.from({ length: 20 }, (_, room) => Array.from({ length: 500 }, (_, n) =>
      msg(`m${room}-${n}`, `${words[(n * 7 + room) % words.length]} message number ${n} about ${words[(n * 3) % words.length]} and the weekend plan for everyone`, { timestamp: new Date(T - n * 60_000) })));
    const index = new MessageSearchIndex();
    rooms.forEach((messages, room) => index.setRoom(`r${room}`, messages));
    expect(index.messageCount).toBe(10_000);
    // Median of five runs, so one slow moment on a busy machine doesn't fail it.
    const runs: number[] = [];
    let result = index.search('contract');
    let rare = result;
    for (let run = 0; run < 5; run += 1) {
      const started = performance.now();
      result = index.search('contract');
      rare = index.search('number 499 about');
      runs.push(performance.now() - started);
    }
    const elapsed = runs.sort((a, b) => a - b)[2];
    expect(result.total).toBeGreaterThan(100);
    expect(result.hits).toHaveLength(50);
    expect(rare.total).toBe(20);
    expect(elapsed).toBeLessThan(200);
  });
});

describe('grouped search', () => {
  it('groups name matches into Chats (with history) and Contacts (no messages yet), and text into Messages', () => {
    const index = new MessageSearchIndex();
    index.setRoom('r-mira', [msg('a', 'Mira sent the contract')]);
    const result = groupedSearch('mi', [
      { roomId: 'r-mira', name: 'Mira', hasHistory: true },
      { roomId: 'r-mina', name: 'Mína', hasHistory: false },
      { roomId: 'r-dad', name: 'Dad', hasHistory: true },
    ], index);
    expect(result.chats.map((hit) => hit.name)).toEqual(['Mira']);
    expect(result.contacts.map((hit) => hit.name)).toEqual(['Mína']);
    expect(result.contacts[0].ranges).toEqual([[0, 2]]);
    expect(result.messages.total).toBe(1);
  });

  it('only searches messages of the people passed in (archived chats stay out)', () => {
    const index = new MessageSearchIndex();
    index.setRoom('r-archived', [msg('a', 'contract')]);
    expect(groupedSearch('contract', [{ roomId: 'r-dad', name: 'Dad', hasHistory: true }], index).messages.total).toBe(0);
  });

  it('matches names with Bangla, emoji and accents', () => {
    expect(matchName('রিনা আপা', 'আপা')).toEqual({ ranges: [[5, 8]] });
    expect(matchName('Zoë 🌸', 'zoe')).toEqual({ ranges: [[0, 3]] });
    expect(matchName('Dad', 'mom')).toBeUndefined();
  });
});
