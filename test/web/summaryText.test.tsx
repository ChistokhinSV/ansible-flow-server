// AFS-395: a summary a flow rendered is somebody's Markdown and HTML with a run's values in it.
// The pages show its text and its harmless structure, and nothing that runs, loads or leaves.
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { EndSummaries, SummaryText, summaryHtml } from '../../src/web/summaryText';

afterEach(cleanup);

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
        '<form action="/api/v1/session"><input name="password"><button>Sign in</button></form>',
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
