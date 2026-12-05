/** 탱크옥션 목록 API의 상태 코드(sta2) → 사건상태. 코드는 검색 화면의 진행상태 옵션 값(2026-12-05 확인). */
const LIST_STATUS_LABELS: Record<number, string> = {
  1310: "변경",
  1311: "변경",
  1312: "미진행",
  1313: "정지",
  1314: "불허가",
  1316: "미진행",
  1317: "미진행",
  1410: "각하",
  1411: "기각",
  1415: "취하",
};

export type ListStatusItem = { tid?: number | string; sta2?: number | string };

export function listStatusLabel(sta2: number | string | undefined): string | null {
  return LIST_STATUS_LABELS[Number(sta2)] ?? null;
}

export function tidFromLink(link: string | null | undefined): string | null {
  return link?.match(/[?&]tid=(\d+)/)?.[1] ?? null;
}
