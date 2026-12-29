import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatFooter } from './ChatFooter';

const mockUseChat = jest.fn();
const mockUseFiles = jest.fn();
jest.mock('../../context/ChatContext', () => ({ useChat: () => mockUseChat() }));
jest.mock('../../context/FileContext', () => ({ useFiles: () => mockUseFiles() }));
jest.mock('./ChatFooter.css', () => ({}));
jest.mock('../common/Button.css', () => ({}));

describe('Web chat composer', () => {
  it('uses a labeled multi-line composer and exposes the file-size limit on the attachment control', () => {
    mockUseChat.mockReturnValue({ sendMessage: jest.fn(), sessionHealth: 'healthy', contactIdentity: { verification: 'verified', changeStatus: 'unchanged' } });
    mockUseFiles.mockReturnValue({ transfer: { phase: 'RestartRequired', bytes: 0, total: 0 }, sendFile: jest.fn(), retry: jest.fn(), cancel: jest.fn(), receive: jest.fn() });
    const markup = renderToStaticMarkup(createElement(ChatFooter, { onVerifyContact: () => undefined }));
    expect(markup).toContain('<textarea');
    expect(markup).toContain('aria-label="Write a message"');
    expect(markup).toContain('Attach a photo or file, up to 8 MiB');
    expect(markup).not.toContain('Photos and files up to 8 MiB. You choose when to save a download.');
    expect(markup).toContain('aria-label="Send message"');
  });

  it('offers an explicit verification action for an unverified contact', () => {
    mockUseChat.mockReturnValue({ sendMessage: jest.fn(), sessionHealth: 'healthy', contactIdentity: { verification: 'unverified', changeStatus: 'unchanged' } });
    mockUseFiles.mockReturnValue({ transfer: { phase: 'RestartRequired', bytes: 0, total: 0 }, sendFile: jest.fn(), retry: jest.fn(), cancel: jest.fn(), receive: jest.fn() });
    const markup = renderToStaticMarkup(createElement(ChatFooter, { onVerifyContact: () => undefined }));
    expect(markup).toContain('Before sharing photos and files, check it’s really your contact. It takes a minute.');
    expect(markup).toContain('>Check now</button>');
  });

  // UX A10: before checking, the attach control says why it is off and the banner offers Check now.
  it('labels the disabled attach control with the reason and offers Check now', () => {
    mockUseChat.mockReturnValue({ sendMessage: jest.fn(), sessionHealth: 'healthy', channelHash: 'room', conversations: [{ roomId: 'room', label: 'Alice' }],
      contactIdentity: { verification: 'unverified', changeStatus: 'unchanged' } });
    mockUseFiles.mockReturnValue({ transfer: { phase: 'Idle', bytes: 0, total: 0 }, sendFile: jest.fn(), retry: jest.fn(), cancel: jest.fn(), receive: jest.fn() });
    const markup = renderToStaticMarkup(createElement(ChatFooter, { onVerifyContact: () => undefined }));
    const attach = markup.match(/<button class="composer-tool"[^>]*aria-label="Check Alice first to send files"[^>]*>/)?.[0] ?? '';
    expect(attach).toContain('disabled'); expect(attach).toContain('title="Check Alice first to send files"');
    expect(markup).toContain('aria-describedby="check-files-reason"');
    expect(markup).toContain('id="check-files-reason"');
    expect(markup).toContain('Check now');
  });

  it('while the chat is still opening, files and voice say why they wait and point at nothing missing', () => {
    mockUseChat.mockReturnValue({ sendMessage: jest.fn(), sessionHealth: 'healthy', channelHash: '', openingRoomId: 'room', conversations: [{ roomId: 'room', label: 'Alice' }],
      contactIdentity: { verification: 'unverified', changeStatus: 'unchanged' } });
    mockUseFiles.mockReturnValue({ transfer: { phase: 'Idle', bytes: 0, total: 0 }, sendFile: jest.fn(), retry: jest.fn(), cancel: jest.fn(), receive: jest.fn() });
    const markup = renderToStaticMarkup(createElement(ChatFooter, { onVerifyContact: () => undefined }));
    expect(markup).toContain('aria-label="Files can be sent once this chat is connected."');
    expect(markup.match(/Files can be sent once this chat is connected\./g)?.length).toBeGreaterThanOrEqual(4);
    expect(markup).not.toContain('aria-describedby');
    expect(markup).not.toContain('Check now');
    expect(markup).toContain('placeholder="Message Alice…"');
  });

  // K3-209 D: the limit on the attach control follows the writer flag.
  it('names 25 MiB only when larger files are on', () => {
    mockUseChat.mockReturnValue({ sendMessage: jest.fn(), sessionHealth: 'healthy', contactIdentity: { verification: 'verified', changeStatus: 'unchanged' } });
    const files = { transfer: { phase: 'Idle', bytes: 0, total: 0 }, sendFile: jest.fn(), retry: jest.fn(), cancel: jest.fn(), receive: jest.fn() };
    const markup = (largeFiles: boolean) => { mockUseFiles.mockReturnValue({ ...files, largeFiles }); return renderToStaticMarkup(createElement(ChatFooter, { onVerifyContact: () => undefined })); };
    expect(markup(true)).toContain('Attach a photo or file, up to 25 MiB'); expect(markup(true)).not.toContain('8 MiB');
    expect(markup(false)).toContain('Attach a photo or file, up to 8 MiB'); expect(markup(false)).not.toContain('25 MiB');
  });
});
