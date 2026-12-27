// AFS-395: a summary a flow rendered is somebody's Markdown and HTML with a run's values in it.
// The pages show its text and its harmless structure, and nothing that runs, loads or leaves.
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/web/api';
import {
  EndSummaries,
  forgetSummaryLevel,
  SummaryText,
  summaryHtml,
} from '../../src/web/summaryText';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  forgetSummaryLevel();
});

describe('a summary the flow rendered', () => {
  it('shows Markdown and plain HTML: emphasis, lists, tables, links to the web in a new tab', () => {
    render(
      <SummaryText
        of="gate"
        text={[
          '**2 hosts** will change, <u>tonight</u>:',
          '',
          '- fw-01',
          '- sw-edge-01',
          '',
          '| Host | From | To |',
          '| --- | --- | --- |',
          '| fw-01 | 17.6 | 17.9 |',
          '',
          '<table><tr><td colspan="2">by hand</td></tr></table>',
          '',
          'See [the ticket](https://example.com/change/42).',
        ].join('\n')}
      />,
    );
    const box = document.querySelector('[data-summary="gate"]') as HTMLElement;
    expect(box.querySelector('strong')?.textContent).toBe('2 hosts');
    expect(box.querySelector('u')?.textContent).toBe('tonight');
    expect(box.querySelectorAll('li')).toHaveLength(2);
    expect(box.querySelectorAll('table')).toHaveLength(2);
    expect(box.querySelector('td[colspan="2"]')?.textContent).toBe('by hand');
    const link = box.querySelector('a') as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://example.com/change/42');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('takes out what runs, loads, styles or posts, and keeps the words', () => {
    const html = summaryHtml(
      [
        '<script>window.hit = 1</script>',
        '<p onclick="window.hit = 2" style="position:fixed" class="primary" id="app">words stay</p>',
        '<img src="https://example.com/track.png" onerror="window.hit = 3">',
        '<iframe src="https://example.com/"></iframe>',
        '<form action="/api/v2/session"><input name="password"><button>Sign in</button></form>',
        '<a href="javascript:window.hit = 4" title="said">run</a> <a href="/w/network">inside</a>',
        '<svg><a href="https://example.com"><circle r="4"/></a></svg>',
        '<style>body { display: none }</style>',
        '<div data-afd-node="x" aria-hidden="true">kept text</div>',
        '',
        'A Markdown link too: [md](javascript:window.hit=5) and [data](data:text/html,x).',
      ].join('\n'),
    );
    const box = document.createElement('div');
    box.innerHTML = html;
    expect(box.querySelector('script, style, img, iframe, form, input, button, svg')).toBeNull();
    // No attribute but the few a summary may have; no link that is not to the web.
    const attrs = [...box.querySelectorAll('*')].flatMap((e) => e.getAttributeNames());
    expect([...new Set(attrs)]).toEqual(['title']);
    expect(box.querySelectorAll('a[href]')).toHaveLength(0);
    expect(html).not.toContain('track.png');
    expect(html).not.toContain('window.hit');
    // The words stay, a link's too.
    for (const kept of ['words stay', 'kept text', 'Sign in', 'run', 'inside', 'md', 'data'])
      expect(box.textContent, kept).toContain(kept);
    expect((window as { hit?: number }).hit).toBeUndefined();
  });

  it('AFS-419: trusted also keeps styles and pictures, and still nothing that runs', () => {
    const text = [
      '<p style="color:red;" class="warn">Checked 2 hosts (fw-01, sw-edge-01)</p>',
      '<img src="https://example.com/status.png" alt="status" width="16" onerror="window.hit = 1">',
      '<img src="javascript:window.hit = 2">',
      '<script>window.hit = 3</script><style>body { display: none }</style>',
      '<iframe src="https://example.com/"></iframe><form><input name="password"></form>',
      '<a href="javascript:window.hit = 4" style="color:blue">run</a>',
    ].join('\n');
    const box = document.createElement('div');
    box.innerHTML = summaryHtml(text, 'trusted');
    const p = box.querySelector('p') as HTMLElement;
    expect(p.getAttribute('style')).toBe('color:red;');
    // AFS-485: a class could only be one of the pages' own (a button of the product).
    expect(p.hasAttribute('class')).toBe(false);
    const pictures = box.querySelectorAll('img');
    expect(pictures).toHaveLength(2);
    expect(pictures[0]?.getAttribute('src')).toBe('https://example.com/status.png');
    expect(pictures[0]?.getAttribute('alt')).toBe('status');
    expect(pictures[1]?.hasAttribute('src')).toBe(false);
    expect(box.querySelector('script, style, iframe, form, input')).toBeNull();
    expect(box.querySelector('a')?.hasAttribute('href')).toBe(false);
    expect(box.innerHTML).not.toContain('window.hit');
    // The same text at the default level: the words, without styles or pictures.
    const safe = document.createElement('div');
    safe.innerHTML = summaryHtml(text);
    expect(safe.querySelector('img, [style], [class]')).toBeNull();
    expect(safe.textContent).toContain('Checked 2 hosts');
  });

  it('AFS-419: shows a summary at the level the server says', async () => {
    const meta = vi
      .spyOn(api, 'meta')
      .mockResolvedValue({ name: 'Ansible Flow Server', version: '1.4.0', summaryHtml: 'trusted' });
    render(<SummaryText of="end" text={'<p style="color:red;">Checked 2 hosts</p>'} />);
    await waitFor(() =>
      expect(document.querySelector('[data-summary="end"] p')?.getAttribute('style')).toBe(
        'color:red;',
      ),
    );
    // Asked once per page, not once per summary.
    render(<SummaryText of="other" text="two" />);
    expect(meta).toHaveBeenCalledTimes(1);
  });

  it("a run's ends: under Summary, without the approvals' (their cards show them)", () => {
    const { container } = render(
      <EndSummaries
        summaries={{ N1: 'Asked: 2 hosts', N9: 'Changed **2** hosts', N8: '  ' }}
        approvals={{ N1: { status: 'approved' } }}
      />,
    );
    const shown = [...container.querySelectorAll('[data-summary]')];
    expect(shown.map((s) => s.getAttribute('data-summary'))).toEqual(['N9']);
    expect(container.querySelector('h2')?.textContent).toBe('Summary');
    cleanup();
    // Nothing rendered by the flow: no section at all.
    expect(render(<EndSummaries summaries={undefined} />).container.innerHTML).toBe('');
  });
});
