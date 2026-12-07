import { hasJuniorUnknownDeposit, opposableDeposit } from "./opposable-deposit.util";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, IsNull, Like, Not, Repository } from "typeorm";
import { Auction } from "../auctions/auction.entity";
import { isClosedCaseState } from "../auctions/crawl-item-validation.util";
import { RedevelopmentPoint, RedevelopmentZone } from "./entities/redevelopment-zone.entity";
import {
  RedevelopmentTraceFailure,
  TraceFailureReason,
} from "./entities/redevelopment-trace-failure.entity";

/** 표준 레이 캐스팅(ray casting) 알고리즘 — 점이 다각형 내부에 있는지
 * 판별한다. 꼭짓점이 시계/반시계 어느 방향으로 그려졌든 동작한다. */
function isPointInPolygon(point: { lat: number; lng: number }, polygon: RedevelopmentPoint[]): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].lng;
    const yi = polygon[i].lat;
    const xj = polygon[j].lng;
    const yj = polygon[j].lat;
    const intersects =
      yi > point.lat !== yj > point.lat &&
      point.lng < ((xj - xi) * (point.lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function normalizePolygon(raw: unknown): RedevelopmentPoint[] {
  if (!Array.isArray(raw)) {
    throw new BadRequestException("구역 경계(polygon)가 필요합니다.");
  }
  const points = raw
    .map((p) => {
      const lat = Number((p as { lat?: unknown })?.lat);
      const lng = Number((p as { lng?: unknown })?.lng);
      return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
    })
    .filter((p): p is RedevelopmentPoint => p !== null);
  if (points.length < 3) {
    throw new BadRequestException("구역 경계는 최소 3개의 꼭짓점이 필요합니다.");
  }
  return points;
}

@Injectable()
export class RedevelopmentService {
  constructor(
    @InjectRepository(RedevelopmentZone)
    private readonly zoneRepo: Repository<RedevelopmentZone>,
    @InjectRepository(Auction)
    private readonly auctionRepo: Repository<Auction>,
    @InjectRepository(RedevelopmentTraceFailure)
    private readonly traceFailureRepo: Repository<RedevelopmentTraceFailure>,
  ) {}

  listTraceFailures() {
    return this.traceFailureRepo.find({ order: { lastSeenAt: "DESC", createdAt: "DESC" } });
  }

  /** 경계 자동 추출 실패를 기록한다.
   *
   * 같은 이미지가 반복 실패해도 행을 쌓지 않고 횟수만 올린다 — 관리자가
   * 같은 구역을 여러 번 열어보는 게 자연스러운 흐름이라, 그때마다 새 행이
   * 생기면 목록이 금방 쓸모없어진다. */
  async recordTraceFailure(input: {
    zoneId?: string | null;
    zoneName?: string;
    imageUrl?: string;
    imageWidth?: number;
    imageHeight?: number;
    reason?: string;
    summary?: string;
    detail?: Record<string, unknown> | null;
  }) {
    const VALID: TraceFailureReason[] = ["NO_RED", "NOT_ENCLOSED", "TOO_SMALL", "TOO_LARGE"];
    const reason = VALID.includes(input.reason as TraceFailureReason)
      ? (input.reason as TraceFailureReason)
      : "NOT_ENCLOSED";
    const imageUrl = (input.imageUrl ?? "").trim();
    if (!imageUrl) throw new BadRequestException("실패한 이미지 URL이 필요합니다.");

    const now = new Date();
    const existing = await this.traceFailureRepo.findOne({ where: { imageUrl } });
    if (existing) {
      existing.occurrences += 1;
      existing.lastSeenAt = now;
      existing.reason = reason;
      existing.summary = input.summary ?? existing.summary;
      existing.detail = input.detail ?? existing.detail;
      existing.zoneId = input.zoneId ?? existing.zoneId;
      existing.zoneName = input.zoneName ?? existing.zoneName;
      // 다시 실패했다면 아직 해결된 게 아니다.
      existing.resolvedAt = null;
      return this.traceFailureRepo.save(existing);
    }
    return this.traceFailureRepo.save(
      this.traceFailureRepo.create({
        zoneId: input.zoneId ?? null,
        zoneName: input.zoneName ?? "",
        imageUrl,
        imageWidth: input.imageWidth ?? 0,
        imageHeight: input.imageHeight ?? 0,
        reason,
        summary: input.summary ?? "",
        detail: input.detail ?? null,
        occurrences: 1,
        lastSeenAt: now,
      }),
    );
  }

  async resolveTraceFailure(id: string) {
    const row = await this.traceFailureRepo.findOne({ where: { id } });
    if (!row) throw new NotFoundException("실패 기록을 찾을 수 없습니다.");
    row.resolvedAt = new Date();
    return this.traceFailureRepo.save(row);
  }

  async deleteTraceFailure(id: string) {
    await this.traceFailureRepo.delete(id);
    return { ok: true };
  }

  listZones() {
    return this.zoneRepo.find({ order: { createdAt: "ASC" } });
  }

  async createZone(body: {
    name?: string;
    region?: string;
    stage?: string;
    projectType?: string;
    memo?: string;
    polygon?: unknown;
    color?: string;
    boundaryType?: string;
    referenceImageUrl?: string | null;
  }) {
    const name = body.name?.trim();
    if (!name) throw new BadRequestException("구역명을 입력해주세요.");
    const zone = this.zoneRepo.create({
      name,
      region: body.region?.trim() ?? "",
      stage: body.stage?.trim() ?? "",
      projectType: body.projectType?.trim() || null,
      memo: body.memo?.trim() || null,
      polygon: normalizePolygon(body.polygon),
      color: body.color?.trim() || null,
      boundaryType: (body.boundaryType as RedevelopmentZone["boundaryType"]) ?? "MANUAL",
      referenceImageUrl: body.referenceImageUrl?.trim() || null,
    });
    return this.zoneRepo.save(zone);
  }

  async updateZone(
    id: string,
    body: {
      name?: string;
      region?: string;
      stage?: string;
      projectType?: string;
      memo?: string;
      polygon?: unknown;
      color?: string | null;
      boundaryType?: string;
      referenceImageUrl?: string | null;
    },
  ) {
    const zone = await this.zoneRepo.findOne({ where: { id } });
    if (!zone) throw new NotFoundException("구역을 찾을 수 없습니다.");
    if (body.name !== undefined) zone.name = body.name.trim();
    if (body.region !== undefined) zone.region = body.region.trim();
    if (body.stage !== undefined) zone.stage = body.stage.trim();
    if (body.projectType !== undefined) zone.projectType = body.projectType.trim() || null;
    if (body.memo !== undefined) zone.memo = body.memo.trim() || null;
    if (body.polygon !== undefined) zone.polygon = normalizePolygon(body.polygon);
    if (body.color !== undefined) zone.color = body.color?.trim() || null;
    if (body.boundaryType !== undefined) zone.boundaryType = body.boundaryType as RedevelopmentZone["boundaryType"];
    if (body.referenceImageUrl !== undefined) zone.referenceImageUrl = body.referenceImageUrl?.trim() || null;
    return this.zoneRepo.save(zone);
  }

  /** 관심 구역 표시만 바꾼다. updatedAt은 그대로 둔다 — 올라가면 "마지막 반영 시각"이 흐려지고,
   * 직접 고친 구역(MANUAL)으로 오인돼 자동 갱신이 막힐 수 있다. */
  async setZoneInterest(id: string, isInterest: boolean) {
    const res = await this.zoneRepo
      .createQueryBuilder()
      .update()
      .set({ isInterest, updatedAt: () => '"updatedAt"' })
      .where("id = :id", { id })
      .execute();
    if (!res.affected) throw new NotFoundException("구역을 찾을 수 없습니다.");
    return { id, isInterest };
  }

  async deleteZone(id: string) {
    await this.zoneRepo.delete(id);
    return { ok: true };
  }

  /** 지도 표시용 — 좌표가 확보된 경매물건 전체(매도분석 지도 기능이
   * 이미 지오코딩해 캐싱해 둔 auctions.latitude/longitude를 재사용)에
   * 각 물건이 어느 구역(들)에 포함되는지 계산해 붙여 반환한다. */
  async getMapData() {
    const [zones, auctions] = await Promise.all([
      this.listZones(),
      this.auctionRepo.find({
        // 구역 안이거나 경계 100m 이내로 표시된(nearZone) 물건만 가져온다 — 좌표는 전부 저장돼 있어 전부 내려보내면 지도 데이터가 커진다.
        where: { latitude: Not(IsNull()), longitude: Not(IsNull()), nearZone: true },
        select: ["id", "auctionNo", "address", "city", "district", "propType", "salePrice", "appraisedValue", "minPrice", "status", "caseState", "specialNote", "latitude", "longitude"],
      }),
    ]);

    // 대항력·인수조건변경 표시가 있는 물건만 임차현황을 추가로 읽어 보증금을 계산한다(전체를 읽으면 지도 데이터 조회가 무거워진다).
    const opposableIds = auctions.filter((a) => /대항력\s*있는\s*임차인|임차권\s*인수조건\s*변경/.test(a.specialNote ?? "")).map((a) => a.id);
    // 특수조건 표시가 없어도 임차현황에 보증금 "미상"이 있으면 읽는다(지도의 "미상" 필터용).
    const tenantRows = await this.auctionRepo.find({
      where: [
        { id: In(opposableIds) },
        { latitude: Not(IsNull()), longitude: Not(IsNull()), nearZone: true, tenantDetail: Like("%보:미상%") },
      ],
      select: ["id", "tenantDetail", "buildingRegistry"],
    });
    const depositById = new Map(tenantRows.map((r) => [r.id, opposableDeposit(r.tenantDetail, r.buildingRegistry)]));
    const juniorUnknownIds = new Set(tenantRows.filter((r) => hasJuniorUnknownDeposit(r.tenantDetail, r.buildingRegistry)).map((r) => r.id));

    // 구역마다 외곽 사각형을 먼저 구해 두고 그 안에 든 점만 정밀 판정한다. 전부 대조하면(2,600건×2,800구역) 십수 초 동안 서버가 멈춘다.
    const boxes = zones.map((z) => {
      const box = { minLat: 90, maxLat: -90, minLng: 180, maxLng: -180 };
      for (const p of z.polygon ?? []) {
        box.minLat = Math.min(box.minLat, p.lat);
        box.maxLat = Math.max(box.maxLat, p.lat);
        box.minLng = Math.min(box.minLng, p.lng);
        box.maxLng = Math.max(box.maxLng, p.lng);
      }
      return { zone: z, ...box };
    });
    const auctionsWithZones = auctions.map((a) => {
      const point = { lat: a.latitude as number, lng: a.longitude as number };
      const zoneIds = boxes
        .filter((b) => point.lat >= b.minLat && point.lat <= b.maxLat && point.lng >= b.minLng && point.lng <= b.maxLng && isPointInPolygon(point, b.zone.polygon))
        .map((b) => b.zone.id);
      return { ...a, zoneIds, opposableDeposit: depositById.get(a.id) ?? null, juniorUnknown: juniorUnknownIds.has(a.id), isClosedCase: isClosedCaseState(a.caseState) || /^낙찰/.test((a.caseState ?? "").trim()) };
    });

    return { zones, auctions: auctionsWithZones };
  }

  /** 특정 구역 안에 포함된 경매물건 목록(구역 클릭 시 상세 목록용). */
  async getAuctionsInZone(zoneId: string) {
    const zone = await this.zoneRepo.findOne({ where: { id: zoneId } });
    if (!zone) throw new NotFoundException("구역을 찾을 수 없습니다.");
    const auctions = await this.auctionRepo.find({
      where: { latitude: Not(IsNull()), longitude: Not(IsNull()) },
      select: ["id", "auctionNo", "court", "address", "city", "district", "propType", "salePrice", "status", "latitude", "longitude"],
    });
    return auctions.filter((a) =>
      isPointInPolygon({ lat: a.latitude as number, lng: a.longitude as number }, zone.polygon),
    );
  }

  /** 공공데이터 자동 수집 결과를 upsert한다(설계 §6.2) — 프론트에서
   * 지오코딩까지 마친 완성된 구역 레코드를 배치로 받는다. 같은
   * (source, sourceDatasetId, sourceKey) 조합이 이미 있으면 갱신, 없으면
   * 신규 생성한다. 단, 관리자가 그 구역을 MANUAL 경계로 마지막에 직접
   * 수정한 경우(lastAutoSyncedAt보다 updatedAt이 나중이고 boundaryType이
   * MANUAL)는 자동 수집이 덮어쓰지 않고 건너뛴다(수기 보정 보호,
   * 사용자 요청, 2026-08-04: "동일 구역의 신규 파일 업데이트 시 중복
   * 생성하지 말고 갱신"). */
  async bulkUpsertFromSource(
    items: Array<{
      name?: string;
      region?: string;
      stage?: string;
      projectType?: string;
      polygon?: unknown;
      boundaryType?: string;
      source?: string;
      sourceDatasetId?: string;
      sourceKey?: string;
      asOfDate?: string | null;
      referenceImageUrl?: string | null;
      areaSqMeters?: number | null;
    }>,
  ) {
    let created = 0;
    let updated = 0;
    let skippedManualOverride = 0;
    let failed = 0;

    for (const item of items) {
      try {
        const source = (item.source ?? "MANUAL") as RedevelopmentZone["source"];
        const sourceDatasetId = item.sourceDatasetId ?? null;
        const sourceKey = item.sourceKey ?? null;
        const name = item.name?.trim();
        if (!name || !sourceKey) {
          failed += 1;
          continue;
        }
        const polygon = normalizePolygon(item.polygon);

        const existing = sourceKey
          ? await this.zoneRepo.findOne({ where: { source, sourceDatasetId: sourceDatasetId ?? undefined, sourceKey } })
          : null;

        if (existing) {
          const manuallyOverridden =
            existing.boundaryType === "MANUAL" &&
            existing.lastAutoSyncedAt != null &&
            existing.updatedAt > existing.lastAutoSyncedAt;
          if (manuallyOverridden) {
            skippedManualOverride += 1;
            continue;
          }
          existing.name = name;
          existing.region = item.region?.trim() ?? existing.region;
          existing.stage = item.stage?.trim() ?? existing.stage;
          existing.projectType = item.projectType?.trim() || existing.projectType;
          existing.polygon = polygon;
          existing.boundaryType = (item.boundaryType as RedevelopmentZone["boundaryType"]) ?? existing.boundaryType;
          existing.asOfDate = item.asOfDate ?? existing.asOfDate;
          existing.referenceImageUrl = item.referenceImageUrl ?? existing.referenceImageUrl;
          existing.areaSqMeters = item.areaSqMeters ?? existing.areaSqMeters;
          existing.lastAutoSyncedAt = new Date();
          await this.zoneRepo.save(existing);
          updated += 1;
        } else {
          const zone = this.zoneRepo.create({
            name,
            region: item.region?.trim() ?? "",
            stage: item.stage?.trim() ?? "",
            projectType: item.projectType?.trim() || null,
            polygon,
            source,
            sourceDatasetId,
            sourceKey,
            asOfDate: item.asOfDate ?? null,
            referenceImageUrl: item.referenceImageUrl ?? null,
            areaSqMeters: item.areaSqMeters ?? null,
            boundaryType: (item.boundaryType as RedevelopmentZone["boundaryType"]) ?? "CONVEX_HULL_APPROX",
            lastAutoSyncedAt: new Date(),
          });
          await this.zoneRepo.save(zone);
          created += 1;
        }
      } catch {
        failed += 1;
      }
    }

    return { created, updated, skippedManualOverride, failed };
  }
}
