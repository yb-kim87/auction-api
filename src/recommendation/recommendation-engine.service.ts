import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, Repository, MoreThan } from "typeorm";
import { matchesCaseQuery, parseCaseQuery } from "./case-number.util";
import { parseBidderCount } from "./bidder-count.util";
import { Auction } from "../auctions/auction.entity";
import { AuctionStatus } from "../common/constants";
import { UsersService } from "../users/users.service";
import { LoanPolicyService } from "../loan-policy/loan-policy.service";
import { RegulatedRegionService, isRegulatedArea } from "../loan-policy/regulated-region.service";
import { FavoritesService } from "../favorites/favorites.service";
import { ItemAiTag } from "../ai-platform/tag-engine/item-ai-tag.entity";
import {
  parseMoneyToWon,
  parseIncomeToWon,
  requiredEquityForItem,
  selectLoanPolicy,
  matchesProgressStatus,
  matchesFailureRateFilter,
  matchesPropertyType,
  needsCreditScoreWarning,
  type ProgressStatus,
  type RoomDeductionTarget,
} from "./investment-math.util";
import { estimateDefaultProfit } from "./profit-calculator.util";
import { extractRightsAnalysisFacts } from "../ai/rights-analysis-context.util";
import { getRoomDeductionWon } from "./room-deduction.util";
import { sumRecentYearsTradingCount } from "../auctions/trading-count.util";

const PRICE_MERIT_TAG = "가격메리트검토";

/** 임차현황표 텍스트를 임차인 한 명씩(빈 줄 기준 블록) 나눠, 키워드를 가진 임차인 중 대항력이 있는 사람이 있는지 본다.
 * 대항력은 화면(TenantStatusPanel.computeOpposability)과 같은 기준 — 전입일이 말소기준일(등기 원문의 '(말소기준등기)')보다
 * 빠르면 있음. 날짜를 비교할 수 없을 때만 표에 적힌 "대항력 있음/여지 있음" 문구로 대신한다. */
function hasOpposableTenantWithKeyword(
  tableText: string,
  buildingRegistry: string | null | undefined,
  keywords: string[],
): boolean {
  const baseline = extractRightsAnalysisFacts({ buildingRegistry }).baselineCandidate?.date ?? "";
  const kws = keywords.map((k) => k.toLowerCase());
  return tableText.split(/\n\s*\n/).some((block) => {
    if (!block.includes("임차인:")) return false;
    const lower = block.toLowerCase();
    if (!kws.some((k) => lower.includes(k))) return false;
    const moveIn = block.match(/전입:(\d{4}-\d{2}-\d{2})/)?.[1] ?? "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(baseline) && moveIn) return moveIn < baseline;
    return /대항력\s*[:：]?\s*있음|대항력\s*여지\s*있음/.test(block);
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RecommendationCriteria {
  investableWon: number;
  housingCount: number;
  firstTimeBuyer: boolean;
  annualIncomeWon: number | null;
  existingLoanWon: number;
  creditScoreWarning: boolean;
  targetReturnWon: number | null;
}

export interface RecommendationFilters {
  /** 다중 선택 가능(사용자 요청, 2026-07-23) — 하나라도 일치하면 통과. */
  city?: string[];
  propType?: string[];
  maxFailureRate?: string;
  favoritesOnly?: boolean;
  /** 관심물건 모드에서 대출 정보(loanInfoByItemId)를 함께 계산할 추가 물건(입찰계획·최근물건 등). 목록에는 넣지 않는다. */
  loanIds?: string[];
  progressStatus?: ProgressStatus;
  search?: string;
  /** 사용자에게 노출되는 전략 라벨(예: "경쟁이 적은 투자")로 필터링,
   * 다중 선택 가능. */
  strategyLabel?: string[];
  /** 전용면적(㎡) 범위 필터. */
  minArea?: number;
  maxArea?: number;
  /** 조회수 범위(관리자 전용). */
  minViews?: number;
  maxViews?: number;
  /** 낙찰 사례 분석용 입찰자 수 범위(관리자 전용). 지정하면 낙찰 물건만 보고 투자금·진행상태 조건은 적용하지 않는다. */
  minBidders?: number;
  maxBidders?: number;
  /** "N개년 실거래 개수" 필터(사용자 요청, 2026-08-10) — 예: 1개년+10
   * 이면 올해 실거래 건수가 10건 이상인 물건만. tradingYears는 1~3,
   * 항상 올해를 포함해 직전 연도까지 합산한다. 하나만 있으면 무시. */
  tradingYears?: number;
  tradingMinCount?: number;
  /** 권리분석(임차인·점유 현황 + 등기 권리내역) 글에 이 단어 중 하나라도 들어 있는 물건만(사용자 요청, 2026-10-26).
   * 예: "미상". 대소문자는 구분하지 않는다. */
  rightsKeywords?: string[];
  /** 키워드를 찾는 범위: table = 임차현황표([기타사항] 메모 앞까지, 기본값), memo = [기타사항] 메모만, all = 글 전체(메모 + 등기 권리내역 포함). */
  rightsScope?: "table" | "memo" | "all";
  /** true면 키워드를 가진 임차인 중 대항력(전입일 < 말소기준일)이 있는 사람이 있는 물건만. */
  rightsOpposableOnly?: boolean;
}

@Injectable()
export class RecommendationEngineService {
  constructor(
    @InjectRepository(Auction)
    private readonly auctionRepo: Repository<Auction>,
    @InjectRepository(ItemAiTag)
    private readonly tagRepo: Repository<ItemAiTag>,
    private readonly usersService: UsersService,
    private readonly loanPolicyService: LoanPolicyService,
    private readonly regulatedRegionService: RegulatedRegionService,
    private readonly favoritesService: FavoritesService,
  ) {}

  /**
   * 회원정보(Investment Strategy) → 대출정책(Policy Engine) → 조건 필터+랭킹(Recommendation Engine)
   * 순으로 추천 리스트를 만든다. AI는 이 순서를 바꾸지 않는다(가격메리트 태그는 동률 시 보조 신호로만 사용).
   */
  async buildCriteriaForUser(
    username: string,
    overrideInvestableWon?: number,
  ): Promise<RecommendationCriteria | null> {
    const user = await this.usersService.findByUsername(username);
    if (!user) return null;

    const investableWon =
      overrideInvestableWon ?? parseMoneyToWon(user.investableFunds ?? "");
    if (investableWon == null || investableWon <= 0) return null;

    return {
      investableWon,
      housingCount: user.housingCount ?? 0,
      firstTimeBuyer: user.firstTimeBuyer ?? false,
      annualIncomeWon: parseIncomeToWon(user.annualNetIncome),
      existingLoanWon: parseMoneyToWon(user.existingLoanAmount ?? "") ?? 0,
      creditScoreWarning: needsCreditScoreWarning(user.creditScore),
      targetReturnWon: parseMoneyToWon(user.targetReturn ?? ""),
    };
  }

  async getRecommendations(
    username: string,
    options?: {
      overrideInvestableWon?: number;
      limit?: number;
      offset?: number;
      filters?: RecommendationFilters;
    },
  ): Promise<{
    items: Auction[];
    criteria: RecommendationCriteria | null;
    // 물건마다 규제지역 여부가 달라 적용 정책이 다를 수 있어, 대표값은 더 이상
    // 단일하지 않다. 물건별 정보는 각 item에 부가 필드로 함께 내려준다
    // (아래 loanRatioByItemId/loanPolicyLabelByItemId 참고).
    loanRatio: number | null;
    loanPolicyLabel: string | null;
    loanInfoByItemId: Record<
      string,
      {
        loanRatio: number;
        appraisalRatio: number;
        loanPolicyLabel: string;
        requiredEquity: number;
        regulatedArea: boolean;
        incomeLoanLimit: number | null;
        existingLoanWon: number;
        loanUnavailable: boolean;
        roomDeductionWon: number;
        roomDeductionTarget: RoomDeductionTarget;
      }
    >;
    total: number;
    hasMore: boolean;
    creditScoreWarning: boolean;
  }> {
    const criteria = await this.buildCriteriaForUser(username, options?.overrideInvestableWon);
    if (!criteria) {
      if (options?.filters?.favoritesOnly) {
        const favoriteIds = await this.favoritesService.listAuctionIds(username);
        const favorites =
          favoriteIds.length > 0
            ? await this.auctionRepo.find({
                where: { id: In(favoriteIds), status: AuctionStatus.APPROVED },
                order: { createdAt: "DESC" },
              })
            : [];
        const offset = options.offset ?? 0;
        const page =
          options.limit != null
            ? favorites.slice(offset, offset + options.limit)
            : favorites.slice(offset);
        return {
          items: page,
          criteria: null,
          loanRatio: null,
          loanPolicyLabel: null,
          loanInfoByItemId: {},
          total: favorites.length,
          hasMore: offset + page.length < favorites.length,
          creditScoreWarning: false,
        };
      }
      return {
        items: [],
        criteria: null,
        loanRatio: null,
        loanPolicyLabel: null,
        loanInfoByItemId: {},
        total: 0,
        hasMore: false,
        creditScoreWarning: false,
      };
    }

    const policies = await this.loanPolicyService.findAll();
    const regionNames = await this.regulatedRegionService.findAllNames();
    const incomeLoanMultiplier = await this.loanPolicyService.getIncomeLoanMultiplier();

    const filters = options?.filters;
    const favoritesOnly = filters?.favoritesOnly === true;
    const favoriteIds =
      favoritesOnly ? new Set(await this.favoritesService.listAuctionIds(username)) : null;
    const searchQuery = filters?.search?.trim().toLowerCase() || "";
    const caseQuery = parseCaseQuery(searchQuery);

    // 관심물건 모드는 필요한 물건만 읽는다(전체 1만7천여 건을 읽어 거르면 몇십 MB). 검색어가 있으면 전체에서 찾는다.
    const onlyIds =
      favoriteIds && !searchQuery
        ? [...new Set([...favoriteIds, ...(filters?.loanIds ?? [])])].filter((id) => UUID_RE.test(id))
        : null;
    // 거르고 정렬하는 데 필요 없는 큰 글 컬럼은 빼고 읽는다(화면에 보낼 페이지의 물건만 아래에서 전체를 다시 읽는다).
    const bidderMode = !searchQuery && !favoritesOnly && (filters?.minBidders != null || filters?.maxBidders != null);
    const skip = new Set(["education", "priceDetail", "tradingDetail", "bidInfo"]);
    if (bidderMode) skip.delete("bidInfo");
    if (!filters?.rightsKeywords?.length) {
      skip.add("tenantDetail");
      skip.add("buildingRegistry");
    }
    const select = this.auctionRepo.metadata.columns
      .map((column) => column.propertyName)
      .filter((name) => !skip.has(name)) as (keyof Auction)[];
    // 지역은 DB에서 바로 거른다(검색어·관심물건 모드는 지역 필터를 쓰지 않는다).
    const cities = !searchQuery && !favoritesOnly && filters?.city?.length ? filters.city : null;
    const auctions = await this.auctionRepo.find({
      select,
      where: { status: AuctionStatus.APPROVED, ...(onlyIds ? { id: In(onlyIds) } : {}), ...(cities ? { city: In(cities) } : {}), ...(bidderMode ? { salePrice: MoreThan(0) } : {}) },
      order: { createdAt: "DESC" },
    });

    const loanInfoByItemId: Record<
      string,
      {
        loanRatio: number;
        appraisalRatio: number;
        loanPolicyLabel: string;
        requiredEquity: number;
        regulatedArea: boolean;
        incomeLoanLimit: number | null;
        existingLoanWon: number;
        loanUnavailable: boolean;
        roomDeductionWon: number;
        roomDeductionTarget: RoomDeductionTarget;
      }
    > = {};
    const affordable = auctions
      .map((item) => {
        const regulated = isRegulatedArea(item.city, item.district, regionNames);
        const policy = selectLoanPolicy(criteria, regulated, policies, {
          usage: item.usage,
          city: item.city,
          officialLandPrice: item.officialLandPrice,
          specialNote: item.specialNote,
        });
        // 방공제(방빼기) — 실제 임차인 유무와 무관하게 지역 기준 최우선변제금액을
        // 정책에 지정된 적용 대상(감정가/낙찰가/둘 다) 기준 금액에서 min 계산
        // 전에 먼저 차감한다(사용자 요청, 2026-08-05: "감정가면 감정가60%-
        // 방빼기 와 낙찰가80% 중 낮은 금액이 최종 대출 금액"). 최종 min 결과에서
        // 빼는 기존대출(existingLoanWon)과는 계산 시점이 달라 별도 파라미터로
        // 전달한다.
        const roomDeductionTarget = policy?.roomDeductionTarget ?? "none";
        const roomDeductionWon =
          roomDeductionTarget !== "none" ? getRoomDeductionWon(item.city, item.district) : 0;
        const requiredEquity = policy
          ? requiredEquityForItem(
              item.minPrice,
              item.appraisedValue,
              policy,
              criteria.annualIncomeWon ?? undefined,
              criteria.existingLoanWon,
              incomeLoanMultiplier,
              roomDeductionWon,
              roomDeductionTarget,
            )
          : item.minPrice;
        if (policy) {
          const incomeLoanLimit =
            criteria.annualIncomeWon != null
              ? Math.max(0, criteria.annualIncomeWon) * incomeLoanMultiplier
              : null;
          loanInfoByItemId[item.id] = {
            loanRatio: policy.loanRatio,
            appraisalRatio: policy.appraisalRatio,
            loanPolicyLabel: policy.label,
            requiredEquity,
            regulatedArea: regulated,
            incomeLoanLimit,
            existingLoanWon: criteria.existingLoanWon,
            loanUnavailable: policy.loanUnavailable,
            roomDeductionWon,
            roomDeductionTarget,
          };
        }
        const estimatedProfit = policy
          ? estimateDefaultProfit({
              minPrice: item.minPrice,
              appraisedValue: item.appraisedValue,
              area: item.area,
              loanRatioByAppraisal: policy.appraisalRatio,
              loanRatioByBidPrice: policy.loanRatio,
              incomeLoanLimit:
                criteria.annualIncomeWon != null
                  ? Math.max(0, criteria.annualIncomeWon) * incomeLoanMultiplier
                  : null,
              existingLoanWon: criteria.existingLoanWon,
              roomDeductionWon,
              roomDeductionTarget,
              housingCount: criteria.housingCount,
              regulatedArea: regulated,
            }).finalProfit
          : null;
        return { item, requiredEquity, policy, estimatedProfit };
      })
      .filter(
        // 대출 불가 정책(예: 규제지역·1주택 이상)이어도 목록에서 완전히 제외하지
        // 않는다. requiredEquity가 대출한도 0으로 계산돼 필요자금=낙찰가 전액이
        // 되고, 그 값이 투자가능자금 이하일 때만(현금 전액 매수 가능할 때만)
        // 매칭된다.
        // 검색어(주소/사건번호)가 있으면 예산·상세 필터를 전부 건너뛰고 승인된
        // 전체 DB에서 찾는다 — "필터에 걸려 안 보인다"는 혼란을 없애기 위함
        // (사용자 요청, 2026-08-01).
        (row) => {
          if (searchQuery || bidderMode) return true;
          return favoritesOnly
            ? favoriteIds!.has(row.item.id)
            : row.item.minPrice > 0 && row.policy && row.requiredEquity <= criteria.investableWon;
        },
      )
      .filter((row) => {
        if (searchQuery || favoritesOnly || bidderMode) return true;
        if (criteria.targetReturnWon == null) return true;
        return row.estimatedProfit != null && row.estimatedProfit >= criteria.targetReturnWon;
      })
      .filter((row) => {
        // 검색어가 있으면 주소/사건번호 매칭 여부만 본다(다른 필터는 무시).
        if (searchQuery) {
          if (caseQuery) return matchesCaseQuery(row.item.auctionNo ?? "", caseQuery);
          return (
            row.item.address?.toLowerCase().includes(searchQuery) ||
            row.item.auctionNo?.toLowerCase().includes(searchQuery)
          );
        }
        // 관심물건 모드는 상세 필터·검색 조건과 무관하게 관심 등록한 승인
        // 물건 전체를 반환한다. 위 필터에서 이미 관심 ID 여부를 확인했다.
        if (favoritesOnly) return true;
        if (filters?.city && filters.city.length > 0 && !filters.city.includes(row.item.city)) {
          return false;
        }
        if (
          filters?.propType &&
          filters.propType.length > 0 &&
          !filters.propType.some((t) => matchesPropertyType(row.item, t))
        ) {
          return false;
        }
        if (
          filters?.maxFailureRate &&
          !matchesFailureRateFilter(row.item.minPrice, row.item.appraisedValue, filters.maxFailureRate)
        ) {
          return false;
        }
        if (favoriteIds && !favoriteIds.has(row.item.id)) return false;
        if (bidderMode) {
          const bidders = parseBidderCount(row.item.bidInfo);
          if (bidders == null) return false;
          if (filters?.minBidders != null && bidders < filters.minBidders) return false;
          if (filters?.maxBidders != null && bidders > filters.maxBidders) return false;
        }
        if (
          !bidderMode &&
          filters?.progressStatus &&
          !matchesProgressStatus(row.item.bidDate, filters.progressStatus, row.item.caseState)
        ) {
          return false;
        }
        if (
          filters?.strategyLabel &&
          filters.strategyLabel.length > 0 &&
          !row.item.strategyTagsList.some((tag) => filters.strategyLabel!.includes(tag.label))
        ) {
          return false;
        }
        if (filters?.minViews != null && (row.item.views ?? 0) < filters.minViews) return false;
        if (filters?.maxViews != null && (row.item.views ?? 0) > filters.maxViews) return false;
        if (filters?.minArea != null || filters?.maxArea != null) {
          const areaNum = Number.parseFloat(String(row.item.area ?? "").match(/[\d.]+/)?.[0] ?? "");
          if (!Number.isFinite(areaNum)) return false;
          if (filters.minArea != null && areaNum < filters.minArea) return false;
          if (filters.maxArea != null && areaNum > filters.maxArea) return false;
        }
        if (filters?.rightsKeywords && filters.rightsKeywords.length > 0) {
          // 임차인 정보는 "임차현황표 + [기타사항] 메모"로 이어져 있다 — 기본(table)은 메모 앞까지만 본다.
          // 탱크옥션 원문엔 보증금 미상이 "보:이상"/"보:불상"으로 저장된 물건이 있고, 화면(tenant-status.ts
          // normalizeRow)은 이를 "보:미상"으로 바꿔 보여준다 — 검색도 화면과 같은 기준이 되도록 똑같이 맞춘다.
          const tenantText = (row.item.tenantDetail ?? "").replace(/보:(?:이상|불상)(?=\s|$)/g, "보:미상");
          const memoAt = tenantText.indexOf("[기타사항]");
          const scope = filters.rightsScope ?? "table";
          const tableText = memoAt < 0 ? tenantText : tenantText.slice(0, memoAt);
          const memoText = memoAt < 0 ? "" : tenantText.slice(memoAt);
          const rightsText = (
            scope === "table" ? tableText : scope === "memo" ? memoText : `${tenantText}\n${row.item.buildingRegistry ?? ""}`
          ).toLowerCase();
          if (!filters.rightsKeywords.some((k) => rightsText.includes(k.toLowerCase()))) return false;
          // "대항력 있는 임차인만": 같은 임차인 한 명이 키워드를 갖고 있고 대항력도 있어야 한다.
          if (filters.rightsOpposableOnly && !hasOpposableTenantWithKeyword(tableText, row.item.buildingRegistry, filters.rightsKeywords)) {
            return false;
          }
        }
        if (filters?.tradingYears != null && filters?.tradingMinCount != null) {
          const sum = sumRecentYearsTradingCount(row.item.tradingCount, filters.tradingYears);
          if (sum < filters.tradingMinCount) return false;
        }
        return true;
      });

    const priceMeritIds = await this.findPriceMeritItemIds(affordable.map((row) => row.item.id));

    affordable.sort((a, b) => {
      // 검색어가 있으면 사건번호(숫자부분)와 얼마나 정확히 일치하는지를
      // 최우선 정렬 기준으로 쓴다(사용자 요청, 2026-08-09: "689 검색하면
      // 2025타경689가 가장 먼저 떠야하는데 2025타경6890, 2025타경2689
      // 같은게 앞에 나와 찾기 힘들다"). 예산 조건 등은 검색어가 있을 때
      // 이미 위 filter 단계에서 건너뛰므로, 여기서도 검색 관련성이 우선.
      if (searchQuery && !caseQuery) {
        const scoreDiff =
          this.searchRelevanceScore(a.item, searchQuery) - this.searchRelevanceScore(b.item, searchQuery);
        if (scoreDiff !== 0) return scoreDiff;
      }
      // 예산 내에서 가장 비싼(가장 좋은) 물건을 우선 추천
      if (b.requiredEquity !== a.requiredEquity) return b.requiredEquity - a.requiredEquity;
      // 동률일 때만 가격메리트 태그를 보조 신호로 사용
      const meritA = priceMeritIds.has(a.item.id) ? 1 : 0;
      const meritB = priceMeritIds.has(b.item.id) ? 1 : 0;
      if (meritA !== meritB) return meritB - meritA;
      return b.item.createdAt.getTime() - a.item.createdAt.getTime();
    });

    const offset = options?.offset ?? 0;
    const page =
      options?.limit != null ? affordable.slice(offset, offset + options.limit) : affordable.slice(offset);
    // 대표 정책(무주택 기준)은 헤더 요약 문구 등 물건과 무관한 표시에만 사용한다.
    const fallbackPolicy = selectLoanPolicy(criteria, false, policies);
    const pageIds = page.map((row) => row.item.id);
    const fullById = new Map(
      (pageIds.length ? await this.auctionRepo.find({ where: { id: In(pageIds) } }) : []).map((item) => [item.id, item]),
    );
    // 대출 정보도 보내는 물건 것만 담는다(전체를 담으면 응답이 수 MB가 된다).
    const loanInfo: typeof loanInfoByItemId = {};
    for (const id of [...pageIds, ...(filters?.loanIds ?? [])]) {
      if (loanInfoByItemId[id]) loanInfo[id] = loanInfoByItemId[id];
    }
    return {
      items: page.map((row) => fullById.get(row.item.id) ?? row.item),
      criteria,
      loanRatio: fallbackPolicy?.loanRatio ?? null,
      loanPolicyLabel: fallbackPolicy?.label ?? null,
      loanInfoByItemId: loanInfo,
      total: affordable.length,
      hasMore: offset + page.length < affordable.length,
      creditScoreWarning: criteria.creditScoreWarning,
    };
  }

  /** 검색어와 사건번호가 얼마나 정확히 일치하는지 점수화한다(낮을수록
   * 정확한 일치). 사건번호(예: "2025타경689")의 숫자부분이 검색어와
   * 정확히 같은 경우를 최우선으로 두고, 그다음 시작 일치·포함 순으로
   * 낮춘다 — "689"로 검색했을 때 "2025타경6890", "2025타경2689"보다
   * "2025타경689"가 먼저 나오게 하기 위함. */
  private searchRelevanceScore(item: Auction, query: string): number {
    const q = query.trim().toLowerCase();
    const auctionNo = (item.auctionNo ?? "").toLowerCase();
    const address = (item.address ?? "").toLowerCase();
    const numMatch = auctionNo.match(/(\d+)(?!.*\d)/);
    const num = numMatch?.[1] ?? "";

    if (num === q || auctionNo === q) return 0;
    if (num.startsWith(q) || auctionNo.startsWith(q)) return 1;
    if (num.includes(q)) return 2;
    if (auctionNo.includes(q)) return 3;
    if (address.includes(q)) return 4;
    return 5;
  }

  private async findPriceMeritItemIds(itemIds: string[]): Promise<Set<string>> {
    if (itemIds.length === 0) return new Set();
    const rows = await this.tagRepo.find({ where: { itemId: In(itemIds) } });
    const ids = new Set<string>();
    for (const row of rows) {
      try {
        const finalTags: string[] = JSON.parse(row.finalTags);
        if (finalTags.includes(PRICE_MERIT_TAG)) ids.add(row.itemId);
      } catch {
        // 태그 파싱 실패는 무시(추천 자체는 계속 진행)
      }
    }
    return ids;
  }
}
