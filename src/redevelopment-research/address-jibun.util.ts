/** 지번 주소 문자열에서 "…동 889-32"까지의 조회용 주소와 지번을 뽑는다. 도로명 주소·산 지번은 null. */
export function parcelFromAddress(address: string | null | undefined): { query: string; jibun: string } | null {
  const m = (address ?? "").match(/^(.*?(?:^|\s)[가-힣]+(?:\d+가|동|리|가))\s+(\d+(?:-\d+)?)(?=$|[\s,(]|번지|외)/);
  return m ? { query: `${m[1].trim()} ${m[2]}`, jibun: m[2] } : null;
}
