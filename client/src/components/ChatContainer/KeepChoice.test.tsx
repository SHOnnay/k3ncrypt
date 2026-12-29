import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { KeepChoice } from './KeepChoice';

it('offers 1, 3 and 7 days with a visible label and shows the current choice', () => {
  const markup = renderToStaticMarkup(createElement(KeepChoice, { days: 3, onChange: () => undefined, disabled: false }));
  expect(markup).toMatch(/^<label[^>]*>.*Keep.*<select/); expect(markup.match(/<option/g)).toHaveLength(3);
  expect(markup).toContain('<option value="1">1 day</option>'); expect(markup).toContain('<option value="3" selected="">3 days</option>'); expect(markup).toContain('<option value="7">7 days</option>');
});
it('cannot be changed while the file is being sent', () => {
  expect(renderToStaticMarkup(createElement(KeepChoice, { days: 1, onChange: () => undefined, disabled: true }))).toMatch(/<select[^>]*disabled/);
});
