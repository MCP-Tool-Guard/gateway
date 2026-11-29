import type { DescriptionDraft } from '@/lib/api'

export function SentenceReview({ review }: { review: DescriptionDraft }) {
  return (
    <div className="space-y-3 text-sm" aria-label="Sentence review">
      <p className="text-muted-foreground">
        Removed sentences are struck through. Unmarked text is retained.
      </p>
      <p className="whitespace-pre-wrap break-words rounded-lg border p-3">
        {review.sentences.map((sentence, index) => (
          <span key={index}>
            {index > 0 && ' '}
            {sentence.removed ? (
              <del className="text-destructive decoration-2">{sentence.text}</del>
            ) : (
              sentence.text
            )}
          </span>
        ))}
      </p>
      <div>
        <h4 className="mb-2 font-medium">Retained text</h4>
        <p className="whitespace-pre-wrap break-words rounded-lg bg-muted p-3">
          {review.sanitized || 'No text retained.'}
        </p>
      </div>
    </div>
  )
}
