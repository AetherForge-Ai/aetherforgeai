/**
 * Suspense fallback for /markets. It stays in the streamed HTML beside the resolved
 * board, which owns the document h1 (H1-DUP-1).
 */
export function MarketsIndexPending() {
  return (
    <div className="mx-auto max-w-3xl p-6" aria-busy="true">
      <h2 className="text-xl font-semibold">Markets</h2>
    </div>
  );
}
