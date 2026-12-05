import { extractRightsAnalysisFacts } from "../ai/rights-analysis-context.util";

/** 대항력 있는 임차인의 보증금. amount=금액이 확인된 합계(원), unknown=금액 미상인 대항력 임차인이 있음. */
export type OpposableDeposit = { amount: number; unknown: boolean };

/** 임차현황 블록 중 대항력 있는 임차인(전입일이 말소기준일보다 빠름, 기준일을 모르면 "대항력 있음/여지 있음" 표기)의 보증금을 모은다.
 * 같은 임차인이 여러 번 기재되는 경우(임차권 양도·승계)는 전입일+보증금이 같으면 한 번만 더한다. 해당 임차인을 못 찾으면 null. */
export function opposableDeposit(tenantDetail: string | null | undefined, buildingRegistry: string | null | undefined): OpposableDeposit | null {
  const baseline = extractRightsAnalysisFacts({ buildingRegistry: buildingRegistry ?? "" }).baselineCandidate?.date ?? "";
  const known = new Map<string, number>();
  let unknown = false;
  let found = false;
  for (const block of (tenantDetail ?? "").split(/\n\s*\n/)) {
    if (!block.includes("임차인:")) continue;
    const moveIn = block.match(/전입:(\d{4}-\d{2}-\d{2})/)?.[1] ?? "";
    const opposable =
      /^\d{4}-\d{2}-\d{2}$/.test(baseline) && moveIn && !moveIn.startsWith("0000")
        ? moveIn < baseline
        : /대항력\s*[:：]?\s*있음|대항력\s*여지\s*있음/.test(block);
    if (!opposable) continue;
    const deposit = block.match(/보증금\/차임:\s*보:\s*([^\s/]+)/)?.[1] ?? "";
    if (deposit.startsWith("없")) continue;
    found = true;
    const amount = /^[\d,]+원?$/.test(deposit) ? Number(deposit.replace(/\D/g, "")) : 0;
    if (amount > 0) known.set(`${moveIn}|${amount}`, amount);
    else unknown = true;
  }
  if (!found) return null;
  return { amount: [...known.values()].reduce((n, v) => n + v, 0), unknown };
}

/** 대항력 없는(전입일이 말소기준일 이후, 기준일을 모르면 "대항력: 없음") 임차인 중 보증금이 "미상"인 사람이 있는지. 낙찰자 인수 대상은 아니다. */
export function hasJuniorUnknownDeposit(tenantDetail: string | null | undefined, buildingRegistry: string | null | undefined): boolean {
  const baseline = extractRightsAnalysisFacts({ buildingRegistry: buildingRegistry ?? "" }).baselineCandidate?.date ?? "";
  return (tenantDetail ?? "").split(/\n\s*\n/).some((block) => {
    if (!block.includes("임차인:") || !/보증금\/차임:\s*보:\s*미상/.test(block)) return false;
    const moveIn = block.match(/전입:(\d{4}-\d{2}-\d{2})/)?.[1] ?? "";
    return /^\d{4}-\d{2}-\d{2}$/.test(baseline) && moveIn && !moveIn.startsWith("0000")
      ? moveIn >= baseline
      : /대항력\s*[:：]?\s*없음/.test(block);
  });
}
