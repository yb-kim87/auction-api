import { BadRequestException, Body, Controller, Get, Headers, Param, Patch, Post, Query } from "@nestjs/common";
import { getAuthContext, requireAdmin } from "../common/auth-context";
import { AuctionZoneCoordService } from "./auction-zone-coord.service";
import { JaegebalZoneSyncService } from "./jaegebal-zone-sync.service";
import { JaegebalTileRawService } from "./jaegebal-tile-raw.service";
import { RedevelopmentResearchService } from "./redevelopment-research.service";
import { ZoneBlogService } from "./zone-blog.service";

function parseTolerance(raw: unknown, fallback = 30): number {
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new BadRequestException("toleranceM은 0 이상의 숫자여야 합니다.");
  return n;
}

/** 재개발 구역 매물 조사(네이버 매매 매물 + 국토부 실거래, 관리자 전용).
 * 사용자 요청, 2026-10-24: "관심매물을 등록하면 같은 재개발 구역 안 매물(호가)·실거래(최근 1년)를 조사". */
@Controller("redevelopment-research")
export class RedevelopmentResearchController {
  constructor(
    private readonly service: RedevelopmentResearchService,
    private readonly zoneBlog: ZoneBlogService,
    private readonly auctionCoord: AuctionZoneCoordService,
    private readonly jaegebalSync: JaegebalZoneSyncService,
    private readonly tileRaw: JaegebalTileRawService,
  ) {}

  /** 타일 원본 수집(1~21번, 관리자가 넣은 device-id로 서버가 호출해 DB에 저장). 기존 구역 업데이트와 별개. */
  @Post("jaegebal-tiles/run")
  async startTileRaw(@Headers() headers: Record<string, string>, @Body() body: { deviceId?: string; from?: number; to?: number }) {
    requireAdmin(getAuthContext(headers));
    return this.tileRaw.start(String(body?.deviceId ?? ""), Number(body?.from), Number(body?.to));
  }

  @Get("jaegebal-tiles/status")
  async tileRawStatus(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.tileRaw.getStatus();
  }

  @Get("jaegebal-tiles")
  async tileRawList(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.tileRaw.list();
  }

  @Get("jaegebal-tiles/:no")
  async tileRawGet(@Headers() headers: Record<string, string>, @Param("no") no: string) {
    requireAdmin(getAuthContext(headers));
    return this.tileRaw.get(Number(no));
  }

  /** 재개발닷컴 구역을 **지정한 구만**(최대 3개, 요청 간 30초) 가져와 반영한다(백그라운드). 새 구역 추가·단계 갱신,
   * 수집에 없는 구역은 삭제하지 않고 `missingSince`만 표시한다. 진행은 `jaegebal-sync/status`로 확인한다. */
  @Post("jaegebal-sync")
  async startJaegebalSync(@Headers() headers: Record<string, string>, @Body() body: { codes?: string[]; force?: boolean; all?: boolean; tileFrom?: number; tileTo?: number }) {
    requireAdmin(getAuthContext(headers));
    // 구가 3개를 넘거나 all=true(서울 25개 구 전체)면 느린 간격(요청 60초·구 사이 120초, 약 75분)으로 순차 수집하고 첫 보안 확인에서 중단한다.
    const tileRange = body?.tileFrom != null || body?.tileTo != null ? { from: Number(body.tileFrom), to: Number(body.tileTo) } : undefined;
    return this.jaegebalSync.start(Array.isArray(body?.codes) ? body.codes : [], body?.force === true, body?.all === true, "manual", tileRange);
  }

  /** 재개발닷컴 호출에 쓰는 디바이스 아이디(현재 값·기본값). */
  @Get("jaegebal-sync/device-id")
  async jaegebalDeviceId(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.getDeviceSettings();
  }

  /** 디바이스 아이디를 바꿔 저장(빈 값 = 기본값으로 되돌림). 전체·자동 업데이트와 새 구역 경계 받기가 같은 값을 쓴다. */
  @Patch("jaegebal-sync/device-id")
  async jaegebalSaveDeviceId(@Headers() headers: Record<string, string>, @Body() body: { deviceId?: string }) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.saveDeviceId(String(body?.deviceId ?? ""));
  }

  /** 서버가 나가는 공인 IP·현재 배포 id·재배포 가능 여부. */
  @Get("jaegebal-sync/egress")
  async jaegebalEgress(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.getEgressInfo();
  }

  /** Railway 재배포(관리자). 서버가 다시 시작되며 IP가 바뀔 수 있다. */
  @Post("jaegebal-sync/redeploy")
  async jaegebalRedeploy(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.redeploySelf();
  }

  /** 경계 대기 중인 새 구역 목록(큰 범위 1회 요청으로 등록된 구역). */
  @Get("jaegebal-sync/pending-boundaries")
  async jaegebalPendingBoundaries(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.listPendingBoundaries();
  }

  /** 관리자가 고른 새 구역의 정밀 경계를 받는다(구 크기 직사각형 요청, simplify는 관리자가 선택). */
  @Post("jaegebal-sync/pending-boundaries/fetch")
  async jaegebalFetchBoundaries(@Headers() headers: Record<string, string>, @Body() body: { sourceKeys?: string[]; simplify?: string }) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.startBoundaryFetch(Array.isArray(body?.sourceKeys) ? body.sourceKeys : [], String(body?.simplify ?? ""));
  }

  @Get("jaegebal-sync/pending-boundaries/status")
  async jaegebalBoundaryStatus(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.getBoundaryStatus();
  }

  @Get("jaegebal-sync/status")
  async jaegebalSyncStatus(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.getStatus();
  }

  /** 나눠서 실행의 이어하기 위치(다음 시작 타일 번호). */
  @Get("jaegebal-sync/tile-progress")
  async jaegebalTileProgress(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.getTileProgress();
  }

  /** "구역도 업데이트" 탭 상단 요약(재개발닷컴 구역 수·사라진 구역 수·마지막 반영/업데이트). */
  @Get("jaegebal-sync/summary")
  async jaegebalSyncSummary(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.getZoneSummary();
  }

  /** 자동 업데이트 설정 조회(켜짐 여부·주기(일)·대상 구·마지막/다음 실행). */
  @Get("jaegebal-sync/auto")
  async jaegebalAutoSettings(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.getAutoSettings();
  }

  /** 자동 업데이트 설정 저장. 일부만 보내도 된다: { enabled?, intervalDays?(1~365, 기본 14), runHour?(0~23, 기본 3)·runMinute?(0~59, 한국시간), codes? }. */
  @Patch("jaegebal-sync/auto")
  async saveJaegebalAutoSettings(
    @Headers() headers: Record<string, string>,
    @Body() body: { enabled?: boolean; intervalDays?: number; runHour?: number; runMinute?: number; codes?: string[] },
  ) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.saveAutoSettings({
      enabled: typeof body?.enabled === "boolean" ? body.enabled : undefined,
      intervalDays: body?.intervalDays == null ? undefined : Number(body.intervalDays),
      runHour: body?.runHour == null ? undefined : Number(body.runHour),
      runMinute: body?.runMinute == null ? undefined : Number(body.runMinute),
      codes: Array.isArray(body?.codes) ? body.codes : undefined,
    });
  }

  /** 구역 업데이트 실행 이력(최신순, 날짜별 조회용). */
  @Get("jaegebal-sync/runs")
  async jaegebalSyncRuns(@Headers() headers: Record<string, string>, @Query("limit") limit?: string) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.listRuns(limit ? Number(limit) : 100);
  }

  /** 한 번의 업데이트에서 바뀐 구역 목록. */
  @Get("jaegebal-sync/runs/:id")
  async jaegebalSyncRun(@Headers() headers: Record<string, string>, @Param("id") id: string) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.getRun(id);
  }

  /** 한 구역의 누적 변경 이력(예: jaegebal-4296). */
  @Get("jaegebal-sync/zones/:zoneKey/history")
  async jaegebalZoneHistory(@Headers() headers: Record<string, string>, @Param("zoneKey") zoneKey: string) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.getZoneHistory(zoneKey);
  }

  /** 좌표 없는 기존 서울 빌라 경매물건을 서버에서 한 번에 채운다(구역 근처만 저장, 백그라운드). */
  @Post("auction-coords/backfill")
  async startCoordBackfill(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.auctionCoord.startBackfill();
  }

  @Get("auction-coords/status")
  async coordBackfillStatus(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.auctionCoord.getBackfillStatus();
  }

  /** 경매물건이 속한 구역의 조사를 시작한다(백그라운드). 이미 진행 중이면 현재 상태를 돌려준다.
   * 상세를 다 못 가져왔으면(naverDetailRemaining > 0) 같은 호출로 "이어서 수집"한다. */
  @Post("auctions/:auctionId/start")
  async start(
    @Headers() headers: Record<string, string>,
    @Param("auctionId") auctionId: string,
    @Body() body: { toleranceM?: number; tradeLimit?: number; fast?: boolean },
  ) {
    requireAdmin(getAuthContext(headers));
    return this.service.startForAuction(auctionId, parseTolerance(body?.toleranceM), body?.tradeLimit, body?.fast === true);
  }

  /** 경매물건 기준 조사 결과 + 진행 상태(폴링용). */
  @Get("auctions/:auctionId")
  async auctionResult(
    @Headers() headers: Record<string, string>,
    @Param("auctionId") auctionId: string,
    @Query("toleranceM") toleranceM?: string,
  ) {
    requireAdmin(getAuthContext(headers));
    return this.service.getAuctionResearch(auctionId, parseTolerance(toleranceM));
  }

  /** 구역 팝업 조사 표에 함께 들어가는 경매물건 여러 건의 공시가만 한 번에 추정
   * (사용자 요청, 2026-10-25). 네이버/국토부는 부르지 않는 가벼운 경로라 구역 조사와
   * 별개로 호출해도 안전하다. */
  @Post("auctions/official-price-batch")
  async auctionsOfficialPriceBatch(@Headers() headers: Record<string, string>, @Body() body: { ids?: string[] }) {
    requireAdmin(getAuthContext(headers));
    const ids = (body?.ids ?? []).filter((id) => typeof id === "string" && id.trim());
    if (!ids.length) return [];
    if (ids.length > 200) throw new BadRequestException("한 번에 최대 200건까지 조회할 수 있습니다.");
    return this.service.getAuctionsOfficialPriceBatch(ids);
  }

  /** "내 물건" 목록의 재개발 물건 예상 매도가(저장된 조사 자료만 사용). */
  @Post("auctions/expected-sale-batch")
  async auctionsExpectedSaleBatch(@Headers() headers: Record<string, string>, @Body() body: { ids?: string[]; ratePct?: number }) {
    requireAdmin(getAuthContext(headers));
    const ids = (body?.ids ?? []).filter((id) => typeof id === "string" && id.trim());
    if (!ids.length) return [];
    if (ids.length > 200) throw new BadRequestException("한 번에 최대 200건까지 조회할 수 있습니다.");
    const rate = Number(body?.ratePct);
    return this.service.getExpectedSaleBatch(ids, Number.isFinite(rate) && rate > 0 && rate <= 500 ? rate : 126);
  }

  /** 지도용: 조사로 저장된 호가·실거래 점(가격 라벨). */
  @Get("map-points")
  async mapPoints(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.service.getMapPoints();
  }

  /** 구역 기준 조사 결과(구역 라벨을 눌렀을 때) — 경매물건 기준 결과와 같은 모양이고 target만 null. */
  @Get("zones/:zoneId/results")
  async zoneResults(@Headers() headers: Record<string, string>, @Param("zoneId") zoneId: string, @Query("toleranceM") toleranceM?: string) {
    requireAdmin(getAuthContext(headers));
    return { target: null, ...(await this.service.getZoneResults(zoneId, parseTolerance(toleranceM))) };
  }

  /** 재개발 블로그(후니동산)만 다시 조사해 동의율·공문 타임라인을 갱신한다(네이버 부동산·국토부는 부르지 않음). */
  @Post("zones/:zoneId/blog-refresh")
  async blogRefresh(@Headers() headers: Record<string, string>, @Param("zoneId") zoneId: string) {
    requireAdmin(getAuthContext(headers));
    return this.service.refreshBlog(zoneId);
  }

  /** 권리산정기준일 확인 — 서버가 재개발닷컴 상세 페이지를 직접 받아 값을 읽고 저장한다. */
  @Post("zones/:zoneId/right-date/fetch")
  async fetchRightDate(@Headers() headers: Record<string, string>, @Param("zoneId") zoneId: string) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.fetchRightDate(zoneId);
  }

  /** 권리산정기준일 저장(수동 값 전달용). */
  @Post("zones/:zoneId/right-date")
  async saveRightDate(
    @Headers() headers: Record<string, string>,
    @Param("zoneId") zoneId: string,
    @Body() body: { developId?: string; rb?: string | null; rz?: Array<{ d?: string; n?: string | null }> },
  ) {
    requireAdmin(getAuthContext(headers));
    return this.jaegebalSync.saveRightDate(zoneId, body ?? {});
  }

  /** 구역 조사 시작(경매물건 기준 시작과 같은 백그라운드 조사). */
  @Post("zones/:zoneId/start")
  async startZone(
    @Headers() headers: Record<string, string>,
    @Param("zoneId") zoneId: string,
    @Body() body: { tradeLimit?: number; fast?: boolean; toleranceM?: number },
  ) {
    requireAdmin(getAuthContext(headers));
    const run = await this.service.startZone(zoneId, body?.tradeLimit, body?.fast === true, parseTolerance(body?.toleranceM));
    return { zoneId, run };
  }

  /** 구역 목록용: 조사 이력이 있는 모든 구역의 최근 조사 상태(미조사 구역은 행이 없음). */
  @Get("zones-runs")
  async zonesRuns(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.service.listRuns();
  }

  /** 구역 목록에서 저장된 최신 블로그 동의율을 한 번에 표시한다. */
  @Get("zones-blog-consents")
  async zonesBlogConsents(@Headers() headers: Record<string, string>) {
    requireAdmin(getAuthContext(headers));
    return this.zoneBlog.listConsentSummaries();
  }

  /** 빠른 조사로 모은 매물 하나의 상세·단지 정보를 지금 가져온다(네이버 최대 3회). */
  @Post("zones/:zoneId/listings/:articleNo/detail")
  async listingDetail(
    @Headers() headers: Record<string, string>,
    @Param("zoneId") zoneId: string,
    @Param("articleNo") articleNo: string,
  ) {
    requireAdmin(getAuthContext(headers));
    return this.service.fetchListingDetail(zoneId, articleNo);
  }

  /** 구역 기준 조사 상태만 가볍게 조회. */
  @Get("zones/:zoneId/status")
  async zoneStatus(@Headers() headers: Record<string, string>, @Param("zoneId") zoneId: string) {
    requireAdmin(getAuthContext(headers));
    return this.service.getRun(zoneId);
  }
}
