import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import type { Auction } from "../auctions/auction.entity";
import type { AuctionFieldChange } from "../auctions/auction-change.entity";
import type { AuctionSnapshot } from "../auctions/auction-change.util";
import { isClosedCaseState } from "../auctions/crawl-item-validation.util";
import { UserRole } from "../common/constants";
import { TelegramAlertService } from "../kakao-notify/telegram-alert.service";
import { User } from "../users/user.entity";
import { AuctionFavorite } from "./auction-favorite.entity";

const WATCHED_FIELDS = new Set(["salePrice", "caseState", "bidDate", "minPrice"]);

/** 낙찰·종결 상태가 아니었던 물건이 낙찰/상태변경/기일·최저가 변경된 경우의 알림 본문. 알릴 것이 없으면 null. */
export function buildFavoriteChangeMessage(
  before: AuctionSnapshot,
  after: Auction,
  changes: AuctionFieldChange[],
): string | null {
  const wasOngoing = !(Number(before.salePrice ?? 0) > 0) && !isClosedCaseState(String(before.caseState ?? ""));
  if (!wasOngoing) return null;
  const watched = changes.filter((c) => WATCHED_FIELDS.has(c.field));
  if (watched.length === 0) return null;

  const sold = Number(after.salePrice ?? 0) > 0;
  const stateChanged = watched.some((c) => c.field === "caseState");
  const title = sold
    ? "🔨 관심물건 낙찰"
    : stateChanged
      ? `⚠️ 관심물건 상태 변경: ${after.caseState}`
      : "⚠️ 관심물건 입찰 일정·가격 변경";

  return [
    title,
    `[${after.usage || "물건"}] ${after.court || ""} ${after.auctionNo}`.replace(/\s+/g, " "),
    after.address,
    ...watched.map((c) => `· ${c.label}: ${c.oldValue} → ${c.newValue}`),
    after.link || "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** 관리자가 관심등록한 진행 중 물건에 변화가 생기면 텔레그램으로 알린다. */
@Injectable()
export class FavoriteChangeAlertService {
  private readonly logger = new Logger(FavoriteChangeAlertService.name);

  constructor(
    @InjectRepository(AuctionFavorite) private readonly favorites: Repository<AuctionFavorite>,
    private readonly telegram: TelegramAlertService,
  ) {}

  private adminFavorites() {
    return this.favorites
      .createQueryBuilder("f")
      .innerJoin(User, "u", `u.id::text = f."userId"::text`)
      .where("u.role = :role", { role: UserRole.ADMIN });
  }

  async listAdminFavoriteAuctionIds(): Promise<string[]> {
    const rows = await this.adminFavorites().select(`f."auctionId"`, "auctionId").getRawMany<{ auctionId: string }>();
    return rows.map((r) => r.auctionId);
  }

  /** 물건 저장 흐름을 막지 않도록 오류는 삼키고 로그만 남긴다. */
  async notify(before: AuctionSnapshot, after: Auction, changes: AuctionFieldChange[]): Promise<void> {
    try {
      const text = buildFavoriteChangeMessage(before, after, changes);
      if (!text) return;
      const count = await this.adminFavorites().andWhere(`f."auctionId"::text = :id`, { id: after.id }).getCount();
      if (count === 0) return;
      if (!(await this.telegram.send(text))) this.logger.warn(`관심물건 변경 알림 전송 실패: ${after.auctionNo}`);
    } catch (error) {
      this.logger.warn(`관심물건 변경 알림 처리 실패(${after.auctionNo}): ${error instanceof Error ? error.message : error}`);
    }
  }
}
