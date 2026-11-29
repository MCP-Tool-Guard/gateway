type SentenceSpan = { start: number; end: number }
const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' })

export function sentenceSpans(original: string): SentenceSpan[] {
  const spans: SentenceSpan[] = []
  const paragraphs = /\r?\n[\t ]*\r?\n(?:[\t ]*\r?\n)*/g
  let start = 0
  const append = (end: number, separatorEnd: number) => {
    let shadow = ''
    const offsets = [start]
    for (let index = start; index < end; index++) {
      if (original[index] === '\r' && original[index + 1] === '\n') index++
      shadow += original[index] === '\n' ? ' ' : original[index]
      offsets.push(index + 1)
    }
    for (const part of segmenter.segment(shadow)) {
      const span = {
        start: offsets[part.index]!,
        end: offsets[part.index + part.segment.length]!,
      }
      const previous = spans.at(-1)
      const text = original.slice(span.start, span.end)
      if (
        previous &&
        ((previous.start >= start &&
          /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e)\.\s*$/i.test(
            original.slice(previous.start, previous.end),
          )) ||
          !text.replace(/<[^>]*>/g, '').trim() ||
          !original
            .slice(previous.start, previous.end)
            .replace(/<[^>]*>/g, '')
            .trim())
      )
        previous.end = span.end
      else spans.push(span)
    }
    const last = spans.at(-1)
    if (last) last.end = separatorEnd
    else if (separatorEnd > start) spans.push({ start, end: separatorEnd })
    start = separatorEnd
  }
  for (const match of original.matchAll(paragraphs))
    append(match.index, match.index + match[0].length)
  append(original.length, original.length)
  return spans
}
