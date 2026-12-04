export interface ProviderSpeakerTurn {
  readonly offset: number;
  readonly startMs: number;
  readonly speaker?: number;
}

const spokenCharacter = /[\p{L}\p{N}]/u;

/** Normalize for matching only, keeping offsets into the original UTF-16 text. */
function comparableText(text: string): string {
  return text.replace(/[‘’ʼ]/g, "'").replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** Map item-level changes back to the original text, leaving punctuation and spacing intact. */
export function parseSpeakerTurns(
  text: string,
  items: unknown,
  startMs: number,
  endMs: number,
): ProviderSpeakerTurn[] | undefined {
  if (!Array.isArray(items)) return undefined;
  const turns: ProviderSpeakerTurn[] = [];
  const comparableTranscript = comparableText(text);
  let cursor = 0;

  for (const item of items as unknown[]) {
    if (!item || typeof item !== 'object') return undefined;
    if ('Type' in item && item.Type === 'punctuation') continue;
    const content = 'Content' in item ? item.Content : undefined;
    if (typeof content !== 'string' || !content.trim()) return undefined;
    const offset = comparableTranscript.indexOf(comparableText(content), cursor);
    if (offset < 0 || spokenCharacter.test(text.slice(cursor, offset))) return undefined;
    cursor = offset + content.length;

    const label = 'Speaker' in item ? item.Speaker : undefined;
    const match = typeof label === 'string' ? /^(?:spk_)?([0-9]|[12][0-9])$/.exec(label) : null;
    const speaker = match ? Number(match[1]) : undefined;
    const previous = turns.at(-1);
    if (previous && previous.speaker === speaker) continue;
    const time = 'StartTime' in item ? item.StartTime : undefined;
    const itemMs =
      typeof time === 'number' && Number.isFinite(time) ? Math.round(time * 1_000) : startMs;
    turns.push({
      offset: previous ? offset : 0,
      startMs: Math.min(endMs, Math.max(previous?.startMs ?? startMs, itemMs)),
      ...(speaker === undefined ? {} : { speaker }),
    });
    if (turns.length > 128) return undefined;
  }

  const trailingWord = text.slice(cursor).search(spokenCharacter);
  const last = turns.at(-1);
  if (trailingWord !== -1 && last?.speaker !== undefined) {
    turns.push({ offset: cursor + trailingWord, startMs: endMs });
  }
  if (turns.length > 128 || !turns.some(({ speaker }) => speaker !== undefined)) return undefined;
  return turns;
}
