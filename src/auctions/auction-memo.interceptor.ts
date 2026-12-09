import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { map } from "rxjs/operators";
import { getAuthContext } from "../common/auth-context";
import { UserRole } from "../common/constants";

/** 물건 메모·조회수는 관리자 전용(사용자 결정 2026-12-07: 관심 메모와 합치면서 비공개로 전환).
 * 응답 어디에 담기든 관리자가 아니면 물건 객체의 memo를 비운다. 원본(캐시·엔티티)은 건드리지 않고 복사한다. */
export function hideAuctionMemo(value: unknown, depth = 0): unknown {
  if (!value || typeof value !== "object" || depth > 6) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((v) => {
      const r = hideAuctionMemo(v, depth + 1);
      if (r !== v) changed = true;
      return r;
    });
    return changed ? next : value;
  }
  if (Object.prototype.toString.call(value) !== "[object Object]") return value;
  const source = value as Record<string, unknown>;
  let copy: Record<string, unknown> | null = null;
  for (const key of Object.keys(source)) {
    const r = hideAuctionMemo(source[key], depth + 1);
    if (r !== source[key]) (copy ??= { ...source })[key] = r;
  }
  if ("auctionNo" in source && ("caseState" in source || "auctionNoNorm" in source)) {
    if (source.memo) (copy ??= { ...source }).memo = "";
    // 조회수도 관리자 전용(2026-12-09).
    if (source.views) (copy ??= { ...source }).views = 0;
  }
  return copy ?? value;
}

@Injectable()
export class AuctionMemoInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest();
    if (getAuthContext(request.headers).role === UserRole.ADMIN) return next.handle();
    return next.handle().pipe(map((data) => hideAuctionMemo(data)));
  }
}
