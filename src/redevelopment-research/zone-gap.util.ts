/** 구역별 예상 구역갭 — 실거래(갭 = 실매도 − 추정 전세가)와 현재 호가(갭 = (호가 − 추정 전세가) × 0.85, 미체결이라 보수적)를
 * 최근일수록 크게 가중해 평균한다. 공시가를 추정하지 못한 건은 제외한다.
 * 화면 조사표(RedevelopmentEditResearchPanel의 analyzeZoneGap)와 같은 계산이어야 한다. 금액은 만원, rate는 전세가율(1.26). */
type GapListing = { gone?: boolean; priceManwon: number | null; confirmedAt?: string | null; officialPrice: { manwon: number | null } };
type GapTrade = { isCancelled?: boolean; dealAmountManwon: number | null; contractDate: string; officialPrice: { manwon: number | null } };

export function analyzeZoneGap(listings: GapListing[], trades: GapTrade[], rate: number, now = Date.now()): { gap: number; tradeCount: number; listingCount: number } | null {
  const daysSince = (value: string) => {
    const time = new Date(value.replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3")).getTime();
    return Number.isFinite(time) ? Math.max(0, (now - time) / 86_400_000) : 365;
  };
  let weightTotal = 0;
  let weighted = 0;
  let tradeCount = 0;
  let listingCount = 0;
  for (const l of listings) {
    if (l.gone || l.priceManwon == null || l.officialPrice.manwon == null) continue;
    const gap = (l.priceManwon - Math.round(l.officialPrice.manwon * rate)) * 0.85;
    const weight = 0.75 + Math.exp(-daysSince(l.confirmedAt ?? "") / 365) * 0.35;
    weighted += gap * weight;
    weightTotal += weight;
    listingCount += 1;
  }
  for (const t of trades) {
    if (t.isCancelled || t.dealAmountManwon == null || t.officialPrice.manwon == null) continue;
    const gap = t.dealAmountManwon - Math.round(t.officialPrice.manwon * rate);
    const weight = 0.35 + Math.exp(-daysSince(t.contractDate) / 365) * 1.55;
    weighted += gap * weight;
    weightTotal += weight;
    tradeCount += 1;
  }
  if (weightTotal === 0) return null;
  return { gap: Math.round(weighted / weightTotal), tradeCount, listingCount };
}
