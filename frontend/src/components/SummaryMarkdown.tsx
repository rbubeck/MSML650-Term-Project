import Markdown from 'react-markdown';

/** Display generated text as Markdown; never execute HTML or load external media. */
export function SummaryMarkdown({ summary }: { summary: string }) {
  return (
    <div className="recording-summary-markdown">
      <Markdown skipHtml disallowedElements={['a', 'img']} unwrapDisallowed>
        {summary}
      </Markdown>
    </div>
  );
}
