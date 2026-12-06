import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SummaryMarkdown } from './SummaryMarkdown';

describe('SummaryMarkdown', () => {
  it('renders headings, bullet lists and bold text rather than raw Markdown', () => {
    const summary =
      '### Overview\n- Discuss slides.\n\n### Action Items\n- **Task**: Complete slides.';
    const html = renderToStaticMarkup(<SummaryMarkdown summary={summary} />);
    expect(html).toContain('<h3>Overview</h3>');
    expect(html).toContain('<ul>');
    expect(html).toContain('<li>Discuss slides.</li>');
    expect(html).toContain('<strong>Task</strong>: Complete slides.');
    expect(html).not.toContain('###');
    expect(html).not.toContain('**Task**');
  });

  it('keeps ordinary plain-text summaries readable', () => {
    const html = renderToStaticMarkup(<SummaryMarkdown summary="A short conversation." />);
    expect(html).toContain('<p>A short conversation.</p>');
  });

  it('does not render raw HTML, external images or clickable links', () => {
    const summary =
      '<script>alert(1)</script>\n\n![image](https://example.com/p.png)\n\n[Reference](https://example.com)';
    const html = renderToStaticMarkup(<SummaryMarkdown summary={summary} />);
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('href=');
    expect(html).toContain('Reference');
  });
});
