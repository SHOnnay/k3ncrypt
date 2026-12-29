import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AboutVersion } from './AboutVersion';

const sha256 = 'f'.repeat(64);
const text = (props: Parameters<typeof AboutVersion>[0]) => renderToStaticMarkup(createElement(AboutVersion, props));
it('shows the build id and the published hash, and says plainly what the hash cannot prove', () => {
  const markup = text({ ownId: 'aaaaaaaaaaaa', initial: { buildId: 'aaaaaaaaaaaa', sha256 } });
  expect(markup).toContain('aaaaaaaaaaaa'); expect(markup).toContain(sha256);
  expect(markup).toContain('The server that sends you this page also sends this number, so it proves nothing against a dishonest server.');
});
it('never shows the hash of another version as this one, and says when it is not known', () => {
  const other = text({ ownId: 'aaaaaaaaaaaa', initial: { buildId: 'bbbbbbbbbbbb', sha256 } });
  expect(other).not.toContain(sha256); expect(other).toContain('The server has another version now.');
  const none = text({}); expect(none).toContain('Not known'); expect(none).toContain('Not available');
});
