// R3T6-11: a page is printed in the light colours, and is as it was afterwards.
import { afterEach, expect, it } from 'vitest';
import { applyTheme, lightOnPaper } from '../../src/web/theme';

afterEach(() => applyTheme('dark'));

it('prints in the light colours, and goes back to the ones the page had', () => {
  lightOnPaper();
  const root = document.documentElement;
  for (const [choice, theme] of [
    ['dark', 'dark'],
    ['system', undefined],
  ] as const) {
    applyTheme(choice);
    window.dispatchEvent(new Event('beforeprint'));
    window.dispatchEvent(new Event('beforeprint'));
    expect(root.dataset.theme).toBe('light');
    window.dispatchEvent(new Event('afterprint'));
    expect(root.dataset.theme).toBe(theme);
  }
});
