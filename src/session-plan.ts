/** Keep the queue's priority order, skipping notes that would exceed the estimate. */
export function planReviewSession<T extends { estimatedSeconds: number }>(
  queue: readonly T[],
  budgetSeconds: number | null,
): { notes: T[]; estimatedSeconds: number } {
  const notes: T[] = [];
  let estimatedSeconds = 0;
  for (const note of queue) {
    const nextTotal = estimatedSeconds + note.estimatedSeconds;
    if (budgetSeconds !== null && nextTotal > budgetSeconds) continue;
    notes.push(note);
    estimatedSeconds = nextTotal;
  }
  return { notes, estimatedSeconds };
}
