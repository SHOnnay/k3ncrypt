import { readSearchHistory } from './searchHistory';
import { writeMessages } from './messageStore';
import { TestProductStorage } from './testStorage';

class Vault extends TestProductStorage { locked = false; isLocked = () => this.locked; }
const ROOM = '11111111-1111-4111-8111-111111111111';
const message = { id: 'a', sender: 'Mira', text: 'contract', type: 'received' as const, timestamp: new Date(Date.UTC(2026, 11, 2)) };

describe('search history reads', () => {
  it('reads a saved, unarchived chat while unlocked', async () => {
    const vault = new Vault(); await writeMessages(vault, ROOM, [message]);
    expect((await readSearchHistory({ storage: vault, ready: true, saved: [{ roomId: ROOM }] }, ROOM)).map((item) => item.text)).toEqual(['contract']);
  });
  it('returns nothing when locked, not ready, archived or unknown', async () => {
    const vault = new Vault(); await writeMessages(vault, ROOM, [message]);
    const saved = [{ roomId: ROOM }];
    expect(await readSearchHistory({ storage: undefined, ready: true, saved }, ROOM)).toEqual([]);
    expect(await readSearchHistory({ storage: vault, ready: false, saved }, ROOM)).toEqual([]);
    expect(await readSearchHistory({ storage: vault, ready: true, saved: [{ roomId: ROOM, locallyArchived: true }] }, ROOM)).toEqual([]);
    expect(await readSearchHistory({ storage: vault, ready: true, saved }, '22222222-2222-4222-8222-222222222222')).toEqual([]);
    vault.locked = true;
    expect(await readSearchHistory({ storage: vault, ready: true, saved }, ROOM)).toEqual([]);
  });
});
