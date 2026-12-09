/** 입찰 이력 글에서 낙찰 당시 입찰자 수를 읽는다("… 매각 35,333,333원 (입찰 3명, …"). 재매각이 있으면 마지막 낙찰 기준. */
export function parseBidderCount(bidInfo: string | null | undefined): number | null {
  const matches = [...String(bidInfo ?? "").matchAll(/입찰\s*([\d,]+)\s*명/g)];
  if (!matches.length) return null;
  return Number(matches[matches.length - 1][1].replace(/,/g, ""));
}
