/** 검색어가 사건번호면 연도·번호를 돌려준다(아니면 null → 주소·사건번호 부분 일치 검색).
 * "1202", "타경1202", "2024타경1202", "2024 타경 1202", "2024타경"을 사건번호로 본다. */
export function parseCaseQuery(query: string): { year: string | null; number: string | null } | null {
  const q = query.replace(/\s/g, "");
  if (/^\d+$/.test(q)) return { year: null, number: q };
  const match = q.match(/^(\d{4})?타경(\d*)$/);
  if (!match || (!match[1] && !match[2])) return null;
  return { year: match[1] ?? null, number: match[2] || null };
}

/** 번호는 정확히 일치해야 한다(1202로 12028·21202는 나오지 않는다). */
export function matchesCaseQuery(auctionNo: string, query: { year: string | null; number: string | null }): boolean {
  return [...auctionNo.replace(/\s/g, "").matchAll(/(\d{4})타경(\d+)/g)].some(
    ([, year, number]) => (!query.year || year === query.year) && (!query.number || number === query.number),
  );
}
