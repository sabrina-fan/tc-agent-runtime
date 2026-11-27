export const rawChatHybridConfig = Object.freeze({
  method: 'equal-weight-rrf-v1',
  rankConstant: 60,
  candidateK: 10,
  vectorWeight: 1,
  bm25Weight: 1,
  tieBreak: 'chunk-id-ascending',
});

// Scores from the two retrievers have different scales. Fuse their ranks,
// retaining provenance for each contribution rather than treating RRF as cosine.
export function fuseRawChatRankings<T extends { id: string; score: number }>(
  vector: readonly T[],
  bm25: readonly T[],
  topK: number,
) {
  const combined = new Map<
    string,
    {
      item: T;
      score: number;
      retrievalDetails: { vectorRank?: number; bm25Rank?: number; vectorScore?: number; bm25Score?: number };
    }
  >();
  for (const [channel, rows] of [
    ['vector', vector],
    ['bm25', bm25],
  ] as const) {
    const seen = new Set<string>();
    rows.forEach((item, index) => {
      if (seen.has(item.id)) throw new Error('RRF_DUPLICATE_CANDIDATE');
      seen.add(item.id);
      const value = combined.get(item.id) ?? { item, score: 0, retrievalDetails: {} };
      value.score += 1 / (rawChatHybridConfig.rankConstant + index + 1);
      value.retrievalDetails[channel === 'vector' ? 'vectorRank' : 'bm25Rank'] = index + 1;
      value.retrievalDetails[channel === 'vector' ? 'vectorScore' : 'bm25Score'] = item.score;
      combined.set(item.id, value);
    });
  }
  return [...combined.values()]
    .sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id, 'en'))
    .slice(0, topK)
    .map(value => ({ ...value.item, score: value.score, retrievalDetails: value.retrievalDetails }));
}
