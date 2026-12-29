import { resendableMessages } from './resendHistory';
import type { Message } from '../types';

const at = new Date('2026-12-01T10:00:00.000Z');
const message = (id: string, extra: Partial<Message> = {}): Message =>
  ({ id, sender: 'self', text: `text ${id}`, type: 'sent', timestamp: at, delivery: 'pending', ...extra });

describe('K3-308 re-send history', () => {
  it('returns the exact sent text of undelivered messages: waiting, sent and failed', () => {
    expect(resendableMessages([message('waiting'), message('sent', { relayAccepted: true }), message('failed', { delivery: 'failed' })]))
      .toEqual(['waiting', 'sent', 'failed'].map((id) => ({ clientId: id, text: `text ${id}`, sentAt: at.getTime() })));
  });

  it('uses the reference of a file message, not its label', () => {
    expect(resendableMessages([message('file', { text: 'Protected file', media: { kind: 'file', reference: 'k3ncrypt-file-v2:x' } })]))
      .toEqual([{ clientId: 'file', text: 'k3ncrypt-file-v2:x', sentAt: at.getTime() }]);
  });

  it('leaves out delivered, held and received messages, and media whose sent text is unknown', () => {
    expect(resendableMessages([message('delivered', { delivery: 'accepted' }), message('held', { delivery: 'held' }),
      message('received', { type: 'received' }), message('unknown', { text: 'Protected media unavailable', media: { kind: 'file' } })])).toEqual([]);
  });
});
