import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from "@nestjs/common";
import { execSync, spawn, type ChildProcess } from "child_process";
import { existsSync, mkdirSync } from "fs";
import { join } from "path";
import * as http from "http";
import * as https from "https";
import { AuctionsService } from "../auctions/auctions.service";
import { ResaleMatchService } from "../resale-match/resale-match.service";
import { AuctionZoneCoordService } from "../redevelopment-research/auction-zone-coord.service";
import { InterestAuctionAlertService } from "../redevelopment-research/interest-auction-alert.service";
import { nowPartsInKst } from "../common/kst-time.util";
import { CafeKnowledgeService } from "../ai/cafe-knowledge.service";
import type { KnowledgeDraftStatus } from "../ai/knowledge-draft.entity";
import { KnowledgeService } from "../ai/knowledge.service";
import { InjectRepository } from "@nestjs/typeorm";
import type { Repository } from "typeorm";
import { CrawlerLogRow } from "./crawler-log.entity";
import { CrawlerConfigRow } from "./crawler-config.entity";
import {
  initCrawlerConfigStore,
  loadCrawlerConfig,
  saveCrawlerConfig,
} from "./crawler-config.store";
import {
  buildAlgorithmTelegramMessage,
  checkAlgorithmMatch,
  CrawlerTelegramService,
} from "./crawler-algorithm.service";
import { buildDailyJobReport, buildDailyJobSkipMessage, buildPresetNewItemsMessage, type DailyJobPresetResult, type DailyNewItem } from "./crawler-daily-report";
import { mapCrawledItem } from "./crawler-item.mapper";
import type { ListStatusItem } from "../auctions/list-status-sweep.util";
import { filterCollectedUrls } from "./crawler-url.util";
import { randomUUID } from "crypto";
import type {
  CollectUrlsDto,
  CrawlerConfig,
  CrawlerLogEntry,
  CrawlerLoginDto,
  CrawlerSearchConfig,
  CrawlerStatus,
  CrawlerUrlEntry,
  ManageUrlsDto,
  SavedSearchPreset,
  SaveSearchPresetDto,
  StartCrawlDto,
} from "./crawler.types";
import { TODAY_BID_DATE_PRESET_ID, TODAY_BID_DATE_PRESET_LABEL } from "./crawler.types";

/** 매일 작업 한 번에 함께 재조회할 "임차인·점유 현황 대기" 물건 최대 수(한 번에 너무 많으면 조회 대기 시간 초과가 난다). */
const TENANT_PENDING_DAILY_LIMIT = Math.max(0, Number(process.env.CRAWLER_TENANT_PENDING_LIMIT ?? 150) || 150);
/** 매일 작업이 함께 재조회하는 진행 중 관심물건 최대 건수. */
const FAVORITE_PENDING_DAILY_LIMIT = 100;
/** 취하·변경 점검의 하루 목록 요청이 이 횟수를 넘으면 알림에 경고를 붙인다(2026-12-05 실측 9회). */
const STATUS_SWEEP_REQUEST_WARN = 15;

const DEFAULT_WORKER_PORT = Number(process.env.CRAWLER_WORKER_PORT ?? 8765);
const WORKER_START_TIMEOUT_MS = 30_000;
const REMOTE_WORKER_OFFLINE_MESSAGE =
  "관리자 PC가 꺼져 있거나 크롤러 워커에 연결할 수 없습니다. PC에서 auction-api(npm run start:dev)와 크롤러 터널을 실행한 뒤 다시 시도해 주세요.";

// Node 24 undici의 AbortSignal.timeout()은 로컬 fetch가 빈번할 때
// 내부 타이머/소켓 정리 경합으로 AssertionError를 유발할 수 있어(관리자
// 화면의 /status 폴링에서 재현됨), 수동 AbortController로 대체한다.
function abortTimeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof timer.unref === "function") timer.unref();
  return controller.signal;
}

interface SimpleResponse {
  ok: boolean;
  status: number;
  json(): Promise<any>;
}

// Node 24 undici(fetch)의 소켓 종료 처리 버그(AssertionError: false == true,
// Parser.finish/Socket.onHttpSocketEnd)가 크롤러 워커와의 빈번한 로컬 통신에서
// 프로세스를 통째로 죽인다. 이 워커 통신 경로에서만 undici를 완전히 우회하고
// Node 내장 http/https 모듈로 직접 요청한다.
function nodeHttpFetch(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
): Promise<SimpleResponse> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === "https:" ? https : http;
    const headers = { ...init.headers };
    // Content-Length가 없으면 Node가 chunked 인코딩으로 보내는데, 파이썬
    // http.server(BaseHTTPRequestHandler)는 Content-Length만 보고 바디
    // 길이를 읽으므로(청크 디코딩 미지원) 바디가 통째로 무시된다.
    if (init.body != null) {
      headers["Content-Length"] = String(Buffer.byteLength(init.body));
    }
    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: init.method ?? "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          const bodyText = Buffer.concat(chunks).toString("utf8");
          resolve({
            ok: status >= 200 && status < 300,
            status,
            json: async () => (bodyText ? JSON.parse(bodyText) : {}),
          });
        });
      },
    );
    req.on("error", reject);
    if (init.signal) {
      if (init.signal.aborted) {
        req.destroy(new Error("aborted"));
      } else {
        init.signal.addEventListener("abort", () => req.destroy(new Error("aborted")));
      }
    }
    if (init.body) req.write(init.body);
    req.end();
  });
}

@Injectable()
export class CrawlerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CrawlerService.name);
  private workerProcess: ChildProcess | null = null;
  private workerStarting: Promise<void> | null = null;
  private workerCallbackKey = "";
  private readonly logs: CrawlerLogEntry[] = [];
  private readonly maxLogs = 500;
  private localStatus: CrawlerStatus = this.defaultStatus();
  private config: CrawlerConfig = loadCrawlerConfig();
  /** 같은 1분(tick) 안에서의 스케줄러 재진입만 막는 용도(하루 1회 제한
   * 아님) — 재배포로 초기화돼도 문제없다. */
  private lastTickKey = "";
  /** 이 시각 전에는 tickScheduler를 실행하지 않는다(부팅 직후 안전장치,
   * onModuleInit에서 세팅). */
  private schedulerReadyAt = 0;
  /** importItem 콜백 로그에 "[N/전체]" 순번을 붙이기 위한 전용 카운터.
   * localStatus.completed는 워커 폴링이 주기적으로 덮어써 순번 표시에
   * 쓸 수 없다. */
  private importItemCount = 0;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private jobRunning = false;
  /** "주소 추가" 시점에 이미 DB에 있어 작업목록에서 제외된 물건들의 URL
   * ("조회 시작"을 누르면 이 목록으로 매도분석을 시도한다). 사건번호
   * 텍스트 대신 URL로 들고 있어야 법원 간 사건번호 중복으로 엉뚱한
   * 물건이 섞이지 않는다(2026-08-03). */
  private pendingSkipCrawlResaleLinks: string[] = [];

  /** "요청한 N건 중 매도분석이 몇 건 됐는지" — 크롤링이 필요했던 물건
   * (importItem 콜백에서 각각 도착)과 건너뛴 중복 물건(즉시 처리)을
   * 하나의 결과로 합쳐서 보여주기 위한 진행 중 요약. "매도분석"
   * 체크박스를 켜고 "조회 시작"을 누른 시점에 새로 초기화되고, 프론트가
   * 이 값을 폴링해 하나의 카드로 보여준다(사용자 요청, 2026-08-03:
   * "241건을 요청하면... 같이 돌리는걸로... 총 결과는 241건 중 몇개가
   * 매칭되었다 나오게"). */
  private resaleRunSummary: {
    totalRequested: number;
    /** 요청한 물건을 실제로 끝까지 검토(완납일 없어서 스킵된 경우 포함)한
     * 건수 — 이게 totalRequested에 도달하면 매도분석이 100% 끝났다는
     * 뜻이라, 프론트가 이 값으로 정확히 "완료"를 판정한다(사용자 요청,
     * 2026-08-03: "매도분석이 끝나는 시점을 우리가 알 수는 없어?"). */
    processed: number;
    attempted: number;
    candidateFound: number;
    displayed: number;
    items: Array<{
      auctionNo: string;
      address: string;
      score: number | null;
      tier: string | null;
      displayed: boolean;
    }>;
  } | null = null;

  constructor(
    private readonly auctionsService: AuctionsService,
    private readonly resaleMatchService: ResaleMatchService,
    private readonly auctionZoneCoord: AuctionZoneCoordService,
    private readonly interestAuctionAlert: InterestAuctionAlertService,
    private readonly telegramService: CrawlerTelegramService,
    private readonly cafeKnowledgeService: CafeKnowledgeService,
    private readonly knowledgeService: KnowledgeService,
    @InjectRepository(CrawlerConfigRow)
    private readonly configRepo: Repository<CrawlerConfigRow>,
    @InjectRepository(CrawlerLogRow)
    private readonly logRepo: Repository<CrawlerLogRow>,
  ) {
    const dataDir = join(process.cwd(), "data", "crawler");
    if (!existsSync(dataDir)) {
      mkdirSync(dataDir, { recursive: true });
    }
  }

  // 기존 고정 프리셋(아파트/다가구/빌라/공매)을 없애고 전부 "관심조건"
  // (SavedSearchPreset)으로 통합하면서, 이미 이 이름을 참조하고 있을 수
  // 있는 예약 스케줄러(schedule.preset)가 계속 동작하도록 서버 기동 시
  // 1회 자동 등록한다. 이미 등록되어 있으면(재기동 등) 건드리지 않는다.
  private migrateLegacyPresetsToSavedSearches() {
    const existingNames = new Set(
      (this.config.savedSearches ?? []).map((item) => item.name),
    );
    const legacyPresets = ["아파트", "다가구", "빌라", "공매"];
    const missing = legacyPresets.filter((name) => !existingNames.has(name));
    if (missing.length === 0) return;

    const now = new Date().toISOString();
    const created = missing.map((name) => ({
      id: randomUUID(),
      name,
      search: this.resolveSearchConfig(name),
      createdAt: now,
      updatedAt: now,
    }));
    this.config = {
      ...this.config,
      savedSearches: [...(this.config.savedSearches ?? []), ...created],
    };
    saveCrawlerConfig(this.config);
  }

  async onModuleInit() {
    this.config = await initCrawlerConfigStore(this.configRepo);
    this.applyScheduleToStatus();
    this.migrateLegacyPresetsToSavedSearches();
    this.pruneOldLogs();

    // 재배포 직후 신구 인스턴스가 잠시 겹치거나 DB 커넥션 풀이 완전히
    // 자리잡기 전에 스케줄러가 도는 것을 막는다(실측: 서버 재기동
    // 11초 뒤 첫 tick에서 caseState·매각기일 필터가 최신 값을 반영하지
    // 못한 목록으로 재조회가 실행됨, 2026-07-20). 부팅 후 최소
    // READY_DELAY_MS가 지나기 전에는 tick을 실행하지 않는다.
    const READY_DELAY_MS = 30_000;
    this.schedulerReadyAt = Date.now() + READY_DELAY_MS;

    // setInterval(60_000)을 서버 기동 시각 기준으로 바로 시작하면, 이후
    // 모든 tick이 항상 "기동 시각의 초"에 걸린다(예: 서버가 X시Y분42초에
    // 뜨면 매 분 42초마다 실행) — 예약 시간(정시 0초)과 최대 59초까지
    // 어긋날 수 있다. 다음 정각(분 경계)까지 먼저 기다린 뒤 매분 정각에
    // 도는 인터벌을 시작한다.
    const msToNextMinute = 60_000 - (Date.now() % 60_000);
    setTimeout(() => {
      void this.tickScheduler();
      this.schedulerTimer = setInterval(() => {
        void this.tickScheduler();
      }, 60_000);
    }, msToNextMinute);
  }

  onModuleDestroy() {
    if (this.schedulerTimer) clearInterval(this.schedulerTimer);
    if (!this.isRemoteWorkerMode()) {
      void this.stopWorker();
    }
  }

  getConfig(): CrawlerConfig {
    this.config = loadCrawlerConfig();
    return structuredClone(this.config);
  }

  updateConfig(partial: Partial<CrawlerConfig>): CrawlerConfig {
    this.config = loadCrawlerConfig();
    const prevSchedule = this.config.schedule;
    const nextSchedule = {
      ...prevSchedule,
      ...partial.schedule,
    };
    if (
      partial.schedule?.enabled === true &&
      !prevSchedule.enabled
    ) {
      nextSchedule.oneTimeCompleted = false;
    }
    if (
      partial.schedule?.repeatDaily === false &&
      prevSchedule.repeatDaily &&
      nextSchedule.enabled
    ) {
      nextSchedule.oneTimeCompleted = false;
    }
    this.config = {
      search: { ...this.config.search, ...partial.search },
      algorithm: { ...this.config.algorithm, ...partial.algorithm },
      schedule: nextSchedule,
      credentials: { ...this.config.credentials, ...partial.credentials },
      naverCredentials: {
        ...this.config.naverCredentials,
        ...partial.naverCredentials,
      },
      savedSearches: partial.savedSearches ?? this.config.savedSearches,
    };
    saveCrawlerConfig(this.config);
    this.applyScheduleToStatus();
    return structuredClone(this.config);
  }

  private applyScheduleToStatus() {
    this.localStatus.scheduledTime = this.config.schedule.time;
    this.localStatus.scheduleEnabled = this.config.schedule.enabled;
    this.localStatus.scheduleRepeatDaily = this.config.schedule.repeatDaily;
    this.localStatus.excludeDuplicates = this.config.schedule.excludeDuplicates;
  }

  private defaultStatus(): CrawlerStatus {
    return {
      workerRunning: false,
      browserReady: false,
      phase: "idle",
      preset: "현재",
      urls: [],
      completed: 0,
      total: 0,
      created: 0,
      updated: 0,
      repeatAfterCollect: false,
      scheduledTime: null,
      scheduleEnabled: false,
      scheduleRepeatDaily: true,
      excludeDuplicates: false,
      error: null,
      lastMessage: null,
    };
  }

  private appendLog(level: CrawlerLogEntry["level"], message: string) {
    const entry: CrawlerLogEntry = {
      at: new Date().toISOString(),
      level,
      message,
      // 이 로그가 스케줄러 실행 도중(collectUrls/startCrawl 내부에서 남는
      // 세부 로그 포함) 남겨졌는지 그대로 기록 — 관리자 화면의 "매일 작업
      // 실행 로그"가 메시지 텍스트 태그에 의존하지 않고 이 플래그만으로
      // 정확히 걸러낼 수 있게 한다.
      scheduler: this.schedulerRunning,
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.splice(0, this.logs.length - this.maxLogs);
    }
    // Railway는 재배포·재시작마다 컨테이너가 통째로 새로 뜨면서 인메모리
    // this.logs가 초기화된다 — "며칠 전 매일 작업이 잘 돌았는지" 확인할
    // 방법이 없다는 문제(사용자 지적, 2026-07-25)라 DB에도 남긴다. insert
    // 실패로 로그 자체가 끊기면 안 되므로 fire-and-forget + 실패는 콘솔에만
    // 남긴다(인메모리 this.logs는 이 실패와 무관하게 계속 쌓인다).
    void this.logRepo
      .insert({ at: new Date(entry.at), level: entry.level, message: entry.message, scheduler: entry.scheduler ?? false })
      .catch((err) => this.logger.error(`크롤러 로그 DB 저장 실패: ${err instanceof Error ? err.message : err}`));
  }

  async getLogs(limit = 200): Promise<CrawlerLogEntry[]> {
    const rows = await this.logRepo.find({
      order: { at: "DESC" },
      take: limit,
    });
    return rows
      .slice()
      .reverse()
      .map((row) => ({
        at: row.at.toISOString(),
        level: row.level,
        message: row.message,
        scheduler: row.scheduler,
      }));
  }

  async clearLogs() {
    this.logs.length = 0;
    await this.logRepo.clear();
  }

  /** 매일 작업 로그를 무기한 쌓아두면 테이블이 계속 커지기만 하므로,
   * 서버 기동 시 1회 30일 지난 로그만 정리한다(일 단위 실행 이력 확인이
   * 목적이라 30일이면 충분, 사용자 요청은 "일별로 진행 여부를 남기고
   * 싶다"였음, 2026-07-25). */
  private pruneOldLogs() {
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    void this.logRepo
      .createQueryBuilder()
      .delete()
      .where("at < :cutoff", { cutoff })
      .execute()
      .catch((err) =>
        this.logger.error(`오래된 크롤러 로그 정리 실패: ${err instanceof Error ? err.message : err}`),
      );
  }

  appendWorkerLog(level: CrawlerLogEntry["level"], message: string) {
    this.appendLog(level, message);
  }

  async getStatus(): Promise<CrawlerStatus> {
    await this.syncWorkerStatus();
    this.applyScheduleToStatus();
    const status: CrawlerStatus = {
      ...this.localStatus,
      remoteWorker: this.isRemoteWorkerMode(),
    };
    if (status.remoteWorker && !status.workerRunning) {
      status.error = REMOTE_WORKER_OFFLINE_MESSAGE;
    }
    return status;
  }

  private workerPort(): number {
    const configured = process.env.CRAWLER_WORKER_URL?.trim();
    if (configured) {
      try {
        const parsed = Number(new URL(configured).port);
        if (parsed > 0) return parsed;
      } catch {
        // ignore invalid URL
      }
    }
    return DEFAULT_WORKER_PORT;
  }

  private workerBaseUrl(): string {
    const configured = process.env.CRAWLER_WORKER_URL?.trim();
    if (configured) {
      return configured.replace(/\/$/, "");
    }
    return `http://127.0.0.1:${this.workerPort()}`;
  }

  private isRemoteWorkerMode(): boolean {
    const configured = process.env.CRAWLER_WORKER_URL?.trim();
    if (!configured) return false;
    try {
      const host = new URL(configured).hostname.toLowerCase();
      return host !== "127.0.0.1" && host !== "localhost";
    } catch {
      return !/^(https?:\/\/)?(127\.0\.0\.1|localhost)/i.test(configured);
    }
  }

  private workerAuthHeaders(): Record<string, string> {
    const secret = process.env.CRAWLER_WORKER_SECRET?.trim();
    if (!secret) return {};
    return { "X-Crawler-Worker-Secret": secret };
  }

  private workerUnavailableMessage(): string {
    return REMOTE_WORKER_OFFLINE_MESSAGE;
  }

  private isWorkerConnectionError(message: string): boolean {
    const lower = message.toLowerCase();
    return (
      lower.includes("econnrefused") ||
      lower.includes("enotfound") ||
      lower.includes("etimedout") ||
      lower.includes("fetch failed") ||
      lower.includes("network") ||
      lower.includes("abort") ||
      lower.includes("socket")
    );
  }

  private crawlerDir() {
    return join(process.cwd(), "crawler");
  }

  private pythonCommand(): string {
    const configured = process.env.PYTHON_PATH?.trim();
    if (configured) return configured;

    if (process.platform === "win32") {
      const candidates = [
        "C:\\Python311\\python.exe",
        "C:\\Python312\\python.exe",
        "C:\\Python310\\python.exe",
      ];
      for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
      }
      return "py";
    }

    return "python";
  }

  private pythonSpawnArgs(runner: string): string[] {
    const command = this.pythonCommand();
    if (command === "py") {
      return ["-3", runner, "serve"];
    }
    return [runner, "serve"];
  }

  private isLocalCallback(url: string) {
    return /^(https?:\/\/)?(127\.0\.0\.1|localhost)(:\d+)?\//i.test(url.trim());
  }

  private primaryCallbackConfig() {
    if (this.isRemoteWorkerMode()) {
      const publicUrl =
        process.env.PUBLIC_API_URL?.trim() ||
        process.env.PRODUCTION_API_URL?.trim();
      if (publicUrl) {
        return {
          callbackUrl: `${publicUrl.replace(/\/$/, "")}/crawler/import-item`,
          callbackSecret: process.env.CRAWLER_SECRET ?? "local-crawler-secret",
        };
      }
    }
    return {
      callbackUrl: `http://127.0.0.1:${process.env.PORT ?? 3001}/crawler/import-item`,
      callbackSecret: process.env.CRAWLER_SECRET ?? "local-crawler-secret",
    };
  }

  private cafeCallbackConfig() {
    const base = this.primaryCallbackConfig();
    return {
      callbackUrl: base.callbackUrl.replace(
        /\/import-item$/,
        "/import-cafe-post",
      ),
      callbackSecret: base.callbackSecret,
    };
  }

  private mirrorCallbackConfig(): {
    callbackUrl: string;
    callbackSecret: string;
  } | null {
    const mirror =
      process.env.CRAWLER_MIRROR_URL?.trim() ||
      process.env.CRAWLER_CALLBACK_URL?.trim();
    if (!mirror || this.isLocalCallback(mirror)) {
      return null;
    }
    const primary = this.primaryCallbackConfig().callbackUrl;
    if (mirror.replace(/\/$/, "") === primary.replace(/\/$/, "")) {
      return null;
    }
    return {
      callbackUrl: mirror,
      callbackSecret: process.env.CRAWLER_SECRET ?? "local-crawler-secret",
    };
  }

  private callbackConfig() {
    return this.primaryCallbackConfig();
  }

  private dualWriteConfig() {
    const primary = this.primaryCallbackConfig();
    const mirror = this.mirrorCallbackConfig();
    return {
      ...primary,
      mirrorCallbackUrl: mirror?.callbackUrl ?? null,
      mirrorCallbackSecret: mirror?.callbackSecret ?? null,
    };
  }

  private workerEnv() {
    const { callbackUrl, callbackSecret, mirrorCallbackUrl } =
      this.dualWriteConfig();
    return {
      ...process.env,
      CRAWLER_WORKER_PORT: String(this.workerPort()),
      CRAWLER_WORKER_SECRET: process.env.CRAWLER_WORKER_SECRET ?? "",
      TANK_AUCTION_USER: process.env.TANK_AUCTION_USER ?? "",
      TANK_AUCTION_PASSWORD: process.env.TANK_AUCTION_PASSWORD ?? "",
      CRAWLER_CALLBACK_URL: callbackUrl,
      CRAWLER_MIRROR_URL: mirrorCallbackUrl ?? "",
      CRAWLER_SECRET: callbackSecret,
    };
  }

  private async workerFetch<T>(
    path: string,
    init?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    try {
      const res = await nodeHttpFetch(`${this.workerBaseUrl()}${path}`, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          ...this.workerAuthHeaders(),
          ...(init?.headers ?? {}),
        },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.logger.warn(
          `[workerFetch] ${init?.method ?? "GET"} ${path} -> ${res.status} ${JSON.stringify(data)}`,
        );
        if (res.status === 401) {
          throw new Error("크롤러 워커 인증 실패 (CRAWLER_WORKER_SECRET 확인)");
        }
        throw new Error(
          typeof data.error === "string"
            ? data.error
            : `워커 요청 실패 (${res.status})`,
        );
      }
      return data as T;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "크롤러 워커 통신 오류";
      if (
        this.isRemoteWorkerMode() &&
        this.isWorkerConnectionError(message)
      ) {
        throw new ServiceUnavailableException(this.workerUnavailableMessage());
      }
      throw new ServiceUnavailableException(message);
    }
  }

  private async isWorkerHealthy(): Promise<boolean> {
    try {
      const res = await nodeHttpFetch(`${this.workerBaseUrl()}/health`, {
        signal: abortTimeoutSignal(this.isRemoteWorkerMode() ? 5000 : 1500),
      });
      if (!res.ok) return false;

      if (this.jobRunning) return true;

      const secret = process.env.CRAWLER_WORKER_SECRET?.trim();
      if (!secret || this.isRemoteWorkerMode()) return true;

      const statusRes = await nodeHttpFetch(`${this.workerBaseUrl()}/status`, {
        signal: abortTimeoutSignal(3000),
        headers: this.workerAuthHeaders(),
      });
      return statusRes.ok;
    } catch {
      return false;
    }
  }

  private forceKillLocalWorkerPort(): void {
    if (this.isRemoteWorkerMode() || process.platform !== "win32") return;
    try {
      execSync(
        `powershell -NoProfile -Command "$p=(Get-NetTCPConnection -LocalPort ${this.workerPort()} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess; if ($p) { Stop-Process -Id $p -Force }"`,
        { stdio: "ignore" },
      );
    } catch {
      // ignore
    }
  }

  private async ensureRemoteWorker(): Promise<void> {
    if (await this.isWorkerHealthy()) {
      this.localStatus.workerRunning = true;
      const { callbackUrl, callbackSecret, mirrorCallbackUrl } =
        this.dualWriteConfig();
      this.workerCallbackKey = `${callbackUrl}|${callbackSecret}|${mirrorCallbackUrl ?? ""}`;
      return;
    }
    this.localStatus.workerRunning = false;
    this.localStatus.browserReady = false;
    throw new ServiceUnavailableException(this.workerUnavailableMessage());
  }

  private async ensureWorker(): Promise<void> {
    if (this.isRemoteWorkerMode()) {
      await this.ensureRemoteWorker();
      return;
    }

    const { callbackUrl, callbackSecret, mirrorCallbackUrl } =
      this.dualWriteConfig();
    const callbackKey = `${callbackUrl}|${callbackSecret}|${mirrorCallbackUrl ?? ""}`;

    if (await this.isWorkerHealthy()) {
      if (this.workerCallbackKey && this.workerCallbackKey !== callbackKey) {
        this.appendLog(
          "info",
          "크롤러 콜백 설정이 변경되어 워커를 재시작합니다.",
        );
        await this.stopWorker();
      } else {
        this.localStatus.workerRunning = true;
        this.workerCallbackKey = callbackKey;
        return;
      }
    } else if (!this.isRemoteWorkerMode()) {
      const healthOnly = await nodeHttpFetch(`${this.workerBaseUrl()}/health`, {
        signal: abortTimeoutSignal(1500),
      }).then((res) => res.ok).catch(() => false);
      if (healthOnly) {
        this.appendLog(
          "warn",
          "워커 인증 키가 API와 다릅니다. 기존 워커를 종료하고 다시 시작합니다.",
        );
        this.forceKillLocalWorkerPort();
        this.workerProcess = null;
        this.localStatus.workerRunning = false;
      }
    }

    if (this.workerStarting) {
      await this.workerStarting;
      return;
    }

    this.workerStarting = this.startWorker();
    try {
      await this.workerStarting;
    } finally {
      this.workerStarting = null;
    }
  }

  private async startWorker(): Promise<void> {
    const { callbackUrl, callbackSecret, mirrorCallbackUrl } =
      this.dualWriteConfig();
    const callbackKey = `${callbackUrl}|${callbackSecret}|${mirrorCallbackUrl ?? ""}`;

    const runner = join(this.crawlerDir(), "runner.py");
    if (!existsSync(runner)) {
      throw new ServiceUnavailableException(
        "Python 크롤러(runner.py)를 찾을 수 없습니다.",
      );
    }

    this.appendLog("info", "크롤러 워커를 시작합니다...");
    this.localStatus.phase = "starting";

    const proc = spawn(
      this.pythonCommand(),
      this.pythonSpawnArgs(runner),
      {
        cwd: this.crawlerDir(),
        env: this.workerEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    this.workerProcess = proc;

    proc.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (text) this.logger.log(`[crawler-worker] ${text}`);
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (!text) return;
      if (
        text.includes("ConnectionAbortedError") ||
        text.includes("WinError 10053") ||
        text.includes("BrokenPipeError")
      ) {
        return;
      }
      this.logger.warn(`[crawler-worker] ${text}`);
      if (
        text.includes("Stacktrace:") &&
        text.includes("undetected_chromedriver")
      ) {
        this.appendLog(
          "warn",
          "Chrome 드라이버 오류 — 「워커 재시작」 후 탱크옥션 로그인을 다시 시도해 주세요.",
        );
        return;
      }
      this.appendLog("warn", text);
    });

    proc.on("exit", (code) => {
      this.workerProcess = null;
      this.localStatus.workerRunning = false;
      this.localStatus.browserReady = false;
      if (code !== 0 && code !== null) {
        this.localStatus.phase = "error";
        this.localStatus.error = `워커가 종료되었습니다 (code ${code})`;
        this.appendLog("error", this.localStatus.error);
      }
    });

    const startedAt = Date.now();
    while (Date.now() - startedAt < WORKER_START_TIMEOUT_MS) {
      if (await this.isWorkerHealthy()) {
        this.localStatus.workerRunning = true;
        this.localStatus.phase = "idle";
        this.workerCallbackKey = callbackKey;
        this.appendLog("info", "크롤러 워커가 준비되었습니다.");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    throw new ServiceUnavailableException(
      "크롤러 워커 시작 시간이 초과되었습니다. Python/Selenium 설치를 확인해 주세요.",
    );
  }

  async stopWorker() {
    if (this.isRemoteWorkerMode()) {
      this.localStatus.workerRunning = false;
      this.localStatus.browserReady = false;
      this.localStatus.phase = "idle";
      return;
    }

    if (await this.isWorkerHealthy()) {
      try {
        await this.workerFetch("/shutdown", { method: "POST", body: "{}" });
      } catch {
        this.forceKillLocalWorkerPort();
      }
    } else {
      this.forceKillLocalWorkerPort();
    }
    if (this.workerProcess) {
      this.workerProcess.kill();
      this.workerProcess = null;
    }
    this.localStatus.workerRunning = false;
    this.localStatus.browserReady = false;
    this.localStatus.phase = "idle";
  }

  private mergeWorkerStatus(remote: Partial<CrawlerStatus>) {
    if (this.isRemoteWorkerMode()) {
      this.localStatus = {
        ...this.localStatus,
        ...remote,
        workerRunning: true,
      };
      return;
    }

    // created/updated 뿐 아니라 total 도 워커(server_v3.py) 응답을
    // 그대로 신뢰하면 안 된다 — v3 워커는 목록 수집(/collect-urls-v3)
    // 단계에서는 STATE.total 을 전혀 갱신하지 않고 조회 시작
    // (/crawl/start-v3) 단계에서만 값을 채우므로, collectUrls() 가
    // 방금 세팅한 정확한 total(수집된 URL 개수)을 다음 /status 폴링이
    // 곧바로 0으로 덮어써 "총 작업 개수"가 사라지는 버그가 있었다
    // (2026-07-17 실측). phase가 collecting/idle 일 때는 로컬 total을
    // 유지하고, crawling 단계에서만 워커의 total(진행 중 조회 대상
    // 개수)을 신뢰한다.
    const { created: _c, updated: _u, total: remoteTotal, ...rest } = remote;
    const shouldTrustRemoteTotal =
      remote.phase === "crawling" || remote.phase === "stopped";
    this.localStatus = {
      ...this.localStatus,
      ...rest,
      total: shouldTrustRemoteTotal ? (remoteTotal ?? this.localStatus.total) : this.localStatus.total,
      workerRunning: true,
    };
  }

  private async syncWorkerStatus() {
    if (!(await this.isWorkerHealthy())) {
      if (!this.jobRunning) {
        this.localStatus.workerRunning = false;
        this.localStatus.browserReady = false;
        if (this.localStatus.phase !== "error") {
          this.localStatus.phase = "idle";
        }
      }
      return;
    }

    try {
      const remote = await this.workerFetch<
        Partial<CrawlerStatus> & { events?: string[] }
      >("/status", {
        signal: abortTimeoutSignal(this.jobRunning ? 2500 : 5000),
      });
      if (remote.events?.length) {
        // 워커(v1 Selenium이든 v3 HTTPX든)가 남기는 이벤트는 "조회 완료
        // (N/N)" 같은 작업 전체 요약뿐 아니라, 물건 하나당 결과("저장
        // 완료"/"(변경 없음)"/"저장 스킵")의 유일한 표시 경로이기도 하다.
        // 한때 이 물건별 결과를 /crawler/import-item 콜백(importItem)이
        // 중복으로 다시 찍는다고 보고 여기서 걸러냈지만, 실제로는 콜백이
        // mirror 여부에 따라 로그를 안 남기는 경우가 있어 물건별 로그
        // 자체가 통째로 사라지는 회귀가 있었다(실측: 작업창에서 5건
        // 조회했는데 완료 요약만 남고 개별 물건 로그가 하나도 안 보임,
        // 2026-07-20). 중복 방지는 importItem 콜백 쪽에서 하도록 하고,
        // 여기서는 워커 이벤트를 그대로 통과시킨다.
        for (const message of remote.events) {
          this.appendLog(
            message.includes("실패") ? "error" : "info",
            message,
          );
        }
      }
      this.mergeWorkerStatus(remote);
      // v3 워커(full_httpx_worker.py)는 완료 시 phase="done"으로 보낸다
      // (CrawlerPhase 타입에는 없는 값 — v1 워커의 idle/stopped/error와
      // 다름). 이걸 완료로 인식하지 못해 jobRunning이 계속 true로 남아,
      // 매일 작업의 조회 완료 대기(waitForCrawlIdle)가 타임아웃까지
      // 멈춰있던 버그가 있었다(실측, 2026-07-20).
      if (
        remote.phase === "idle" ||
        remote.phase === "stopped" ||
        remote.phase === "error" ||
        (remote.phase as string) === "done"
      ) {
        this.jobRunning = false;
      }
    } catch {
      if (!this.jobRunning) {
        this.localStatus.workerRunning = false;
      }
    }
  }

  listSavedSearches(): SavedSearchPreset[] {
    this.config = loadCrawlerConfig();
    return this.config.savedSearches ?? [];
  }

  saveSavedSearch(dto: SaveSearchPresetDto): SavedSearchPreset {
    this.config = loadCrawlerConfig();
    const now = new Date().toISOString();
    const list = [...(this.config.savedSearches ?? [])];

    if (dto.id) {
      const index = list.findIndex((item) => item.id === dto.id);
      if (index >= 0) {
        const updated: SavedSearchPreset = {
          ...list[index],
          name: dto.name,
          search: dto.search,
          updatedAt: now,
        };
        list[index] = updated;
        this.config = { ...this.config, savedSearches: list };
        saveCrawlerConfig(this.config);
        return updated;
      }
    }

    const created: SavedSearchPreset = {
      id: randomUUID(),
      name: dto.name,
      search: dto.search,
      createdAt: now,
      updatedAt: now,
    };
    list.push(created);
    this.config = { ...this.config, savedSearches: list };
    saveCrawlerConfig(this.config);
    return created;
  }

  deleteSavedSearch(id: string): { ok: boolean } {
    this.config = loadCrawlerConfig();
    const list = (this.config.savedSearches ?? []).filter(
      (item) => item.id !== id,
    );
    this.config = { ...this.config, savedSearches: list };
    saveCrawlerConfig(this.config);
    return { ok: true };
  }

  private resolveSearchConfig(preset: string, override?: CollectUrlsDto["search"]) {
    this.config = loadCrawlerConfig();
    const base = { ...this.config.search, ...override };

    if (preset === "아파트") {
      return {
        ...base,
        listType: "auction" as const,
        propertyTypes: ["아파트"],
        status: "진행물건",
      };
    }
    if (preset === "공매") {
      return {
        ...base,
        listType: "public" as const,
        propertyTypes: ["다가구주택", "상가주택"],
        status: "기타",
      };
    }
    if (preset === "다가구") {
      return {
        ...base,
        listType: "auction" as const,
        propertyTypes: ["다가구주택", "상가주택"],
        status: "진행물건",
      };
    }
    if (preset === "빌라") {
      return {
        ...base,
        listType: "auction" as const,
        propertyTypes: base.propertyTypes?.length
          ? base.propertyTypes
          : ["연립주택", "다세대주택", "도시형생활주택"],
        status: base.status || "진행물건",
      };
    }

    return base;
  }

  async login(submittedBy: string, dto: CrawlerLoginDto = {}) {
    try {
      return await this.loginOnce(submittedBy, dto);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);
      if (
        message.includes("WinError 193") ||
        message.includes("invalid session id") ||
        message.includes("InvalidSessionId") ||
        message.includes("Win32") ||
        message.includes("ChromeDriver")
      ) {
        this.appendLog("warn", "워커를 재시작한 뒤 로그인을 다시 시도합니다.");
        await this.stopWorker();
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return this.loginOnce(submittedBy, dto);
      }
      throw error;
    }
  }

  private resolveCredentials(dto: CrawlerLoginDto) {
    this.config = loadCrawlerConfig();
    const userId =
      dto.userId?.trim() ||
      this.config.credentials.userId ||
      "";
    const password =
      dto.password ||
      this.config.credentials.password ||
      "";
    return { userId, password };
  }

  private async loginOnce(submittedBy: string, dto: CrawlerLoginDto = {}) {
    const credentials = this.resolveCredentials(dto);

    if (!credentials.userId || !credentials.password) {
      throw new ServiceUnavailableException(
        "탱크옥션 ID와 비밀번호를 입력해 주세요.",
      );
    }

    this.updateConfig({
      credentials: {
        userId: credentials.userId,
        password: credentials.password,
      },
    });

    await this.ensureWorker();
    this.appendLog("info", `${submittedBy}님이 탱크옥션 로그인을 요청했습니다.`);
    const result = await this.workerFetch<{ ok: boolean; message?: string }>(
      "/login",
      {
        method: "POST",
        body: JSON.stringify({
          userId: credentials.userId,
          password: credentials.password,
        }),
      },
    );
    if (result.message) this.appendLog("info", result.message);
    await this.syncWorkerStatus();
    return result;
  }

  private crawlerCredentialBody() {
    const credentials = this.resolveCredentials({});
    return {
      userId: credentials.userId,
      password: credentials.password,
    };
  }

  private markLoginFailure(message: string) {
    this.localStatus.phase = "error";
    this.localStatus.error = message;
    this.localStatus.lastMessage = message;
    this.jobRunning = false;
    this.appendLog("error", message);
  }

  private async ensureCrawlerLoggedIn(
    submittedBy: string,
    retried = false,
    options: { strict?: boolean } = {},
  ) {
    const strict = options.strict ?? true;
    try {
      await this.ensureWorker();
      const credentials = this.resolveCredentials({});
      const session = await this.workerFetch<{
        browserReady: boolean;
        loggedIn: boolean;
      }>("/session");

      if (session.loggedIn) return;

      this.appendLog(
        "info",
        `${submittedBy}: 탱크옥션 로그인이 풀렸습니다 — 저장된 계정으로 자동 로그인합니다.`,
      );

      await this.workerFetch<{ ok: boolean; message?: string; loggedIn?: boolean }>(
        "/ensure-login",
        {
          method: "POST",
          body: JSON.stringify({
            userId: credentials.userId,
            password: credentials.password,
          }),
        },
      );

      const after = await this.workerFetch<{
        browserReady: boolean;
        loggedIn: boolean;
      }>("/session");
      if (!after.loggedIn) {
        const message =
          "탱크옥션 로그인에 실패했습니다. ID/비밀번호를 확인한 뒤 다시 시도해 주세요.";
        this.markLoginFailure(message);
        if (strict) {
          throw new ServiceUnavailableException(message);
        }
        return;
      }

      this.appendLog("info", "탱크옥션 자동 로그인 완료");
      await this.syncWorkerStatus();
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);
      if (
        !retried &&
        (message.includes("WinError 193") ||
          message.includes("invalid session id") ||
          message.includes("InvalidSessionId") ||
          message.includes("Win32") ||
          message.includes("ChromeDriver"))
      ) {
        this.appendLog("warn", "워커를 재시작한 뒤 자동 로그인을 다시 시도합니다.");
        await this.stopWorker();
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await this.ensureCrawlerLoggedIn(submittedBy, true, options);
        return;
      }
      if (strict) {
        this.markLoginFailure(message);
        throw error instanceof ServiceUnavailableException
          ? error
          : new ServiceUnavailableException(message);
      }
      this.appendLog(
        "warn",
        `${submittedBy}: 자동 로그인에 실패했습니다. (${message})`,
      );
    }
  }

  // v3(완전 HTTPX)는 요청마다 자체적으로 로그인하고 세션을 남기지 않는
  // 무상태 구조라, v1처럼 "로그인 상태 유지"라는 개념이 없다. 대신 관리자
  // 화면에서 미리 자격증명이 유효한지 1회 확인시켜 즐겨찾기 조회·주소
  // 추가 버튼을 활성화하는 게이트로 쓴다.
  async checkTankLoginV3(submittedBy: string) {
    await this.ensureWorker();
    try {
      await this.workerFetch<{ ok: boolean }>("/tank-login-check", {
        method: "POST",
        body: "{}",
      });
      this.appendLog("info", "탱크옥션 로그인 확인 완료.");
      return { ok: true };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "로그인 확인 실패";
      this.appendLog("error", `탱크옥션 로그인 확인 실패: ${message}`);
      throw error;
    }
  }

  async listTankFavoriteSearches(submittedBy: string) {
    await this.ensureWorker();
    this.appendLog(
      "info",
      `${submittedBy}님이 탱크옥션 즐겨쓰는 검색 목록을 불러옵니다.`,
    );
    try {
      const result = await this.workerFetch<{
        ok: boolean;
        items: unknown[];
      }>("/tank-favorite-searches", { method: "GET" });
      this.appendLog(
        "info",
        `탱크옥션 즐겨쓰는 검색 ${result.items?.length ?? 0}건을 불러왔습니다.`,
      );
      return result;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "즐겨쓰는 검색 조회 실패";
      this.appendLog("error", `즐겨쓰는 검색 조회 실패: ${message}`);
      throw error;
    }
  }

  // v3(완전 HTTPX)는 브라우저 화면이 없어 "현재 화면 상태"라는 개념
  // 자체가 성립하지 않는다 — 관리자 화면(CrawlerSearchPanel)이 필드별로
  // 빈 값(조건 없음)이거나 채운 값인 완전한 CrawlerSearchConfig 를 항상
  // dto.search로 보낸다. v1의 "현재" 프리셋(관리자 기본 검색조건과
  // 병합)과는 절대 섞지 않는다 — 섞으면 즐겨찾기 원본에 없던 필드에
  // 관리자 기본값이 끼어들어 검색 조건이 의도치 않게 좁아진다(실측:
  // 32건→1건, 2026-07-17). 빈 값인 필드는 build_query_from_search_config
  // (Python)가 "조건 없음"으로 처리하므로, dto.search 자체가 없을 때만
  // (관리자 화면 버그 등 비정상 호출) 방어적으로 막는다.
  async countSearchResultsV3(search?: CrawlerSearchConfig) {
    if (!search) {
      throw new ServiceUnavailableException(
        "건수를 확인할 검색조건이 없습니다.",
      );
    }
    await this.ensureWorker();
    return this.workerFetch<{ ok: boolean; total: number }>(
      "/count-search-v3",
      {
        method: "POST",
        body: JSON.stringify({ search }),
      },
    );
  }

  async collectUrls(dto: CollectUrlsDto, submittedBy: string) {
    const version = dto.crawlerVersion ?? "v1";

    // v3(브라우저 없음)는 "현재 화면 상태"라는 개념이 없다 — 대신 관리자가
    // "검색조건" 탭에 저장해둔 값을 "현재"의 대체로 사용한다. v1/v2는 기존
    // 그대로(브라우저에 남아있는 화면 상태를 그대로 사용) 동작을 유지한다.
    if (version !== "v3") {
      await this.ensureCrawlerLoggedIn(submittedBy);
    } else {
      await this.checkTankLoginV3(submittedBy);
    }

    this.appendLog("info", `${submittedBy}님이 주소 수집을 시작합니다.`);

    let searchConfig: CollectUrlsDto["search"];
    if (version === "v3") {
      // v3는 "현재" 프리셋 개념이 없다 — 관리자 화면(CrawlerSearchPanel)이
      // 필드별로 빈 값(=조건 없음, 전체 조회)이거나 채운 값인 완전한
      // CrawlerSearchConfig를 항상 dto.search로 보낸다. 관심조건/즐겨찾기를
      // 선택하면 그 값 그대로, 아무것도 선택하지 않으면 빈 값 그대로
      // 사용한다 — 관리자 기본 검색조건과는 절대 병합하지 않는다(이유는
      // countSearchResultsV3 주석 참고). dto.search 자체가 없을 때만
      // (관리자 화면 버그 등 비정상 호출) 방어적으로 막는다.
      if (!dto.search) {
        throw new ServiceUnavailableException(
          "검색조건 데이터가 전달되지 않았습니다. 관리자 화면을 새로고침한 뒤 다시 시도해 주세요.",
        );
      }
      searchConfig = dto.search;
    } else {
      const savedPreset = this.listSavedSearches().find(
        (item) => item.name === dto.preset,
      );
      searchConfig = savedPreset
        ? { ...savedPreset.search, ...dto.search }
        : dto.preset === "현재"
          ? undefined
          : this.resolveSearchConfig(dto.preset, dto.search);
    }

    const linkExistingMap =
      await this.auctionsService.getLinkCollectFilterMap();

    this.jobRunning = true;
    this.localStatus.phase = "collecting";
    // 주소 추가는 새로운 작업 목록을 만드는 시작점이므로, 이전 조회의
    // 완료 개수/DB 등록/DB 갱신 수치가 화면에 남아있으면 진행률이
    // 100%를 넘거나 방금 시작한 작업인데도 이전 결과가 섞여 보이는
    // 혼란이 있었다(실측 확인, 2026-07-17). 여기서 초기화한다.
    this.localStatus.completed = 0;
    this.localStatus.created = 0;
    this.localStatus.updated = 0;

    const path = version === "v3" ? "/collect-urls-v3" : "/collect-urls";

    let result: {
      ok: boolean;
      urls: CrawlerUrlEntry[];
      message?: string;
    };
    try {
      result = await this.workerFetch<{
        ok: boolean;
        urls: CrawlerUrlEntry[];
        message?: string;
      }>(path, {
        method: "POST",
        body: JSON.stringify(
          version === "v3"
            ? { preset: dto.preset, clear: dto.clear ?? true, search: searchConfig }
            : {
                preset: dto.preset,
                clear: dto.clear ?? true,
                search: searchConfig,
                ...this.crawlerCredentialBody(),
              },
        ),
        signal: abortTimeoutSignal(600_000),
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "주소 수집에 실패했습니다.";
      this.appendLog(
        "error",
        message.includes("fetch failed")
          ? "크롤러 워커 통신 실패 — 「워커 재시작」 후 다시 시도해 주세요."
          : message,
      );
      throw error;
    } finally {
      this.jobRunning = false;
    }

    if (result.message) this.appendLog("info", result.message);

    const rawUrls = result.urls ?? [];
    const { urls, excluded, deduped, naverRefresh, skippedEntries } =
      filterCollectedUrls(rawUrls, linkExistingMap);

    // 이미 DB에 있어서 작업목록에서 제외된(재크롤링 건너뛴) 물건도
    // 매도분석은 놓치지 않는다 — 기존 DB 정보(주소/완납일 등)만으로도
    // 국토부 실거래가 매칭이 가능하므로 재크롤링을 기다릴 필요가 없다
    // (사용자 요청, 2026-08-01: "중복이라 건너뛰지말고 가지고 있는
    // DB정보를 통해서 국토부 실거래가를 주소로 돌려서 매칭을 해야할꺼
    // 같아"). "주소 추가" 직후 조용히 백그라운드에서 도는 대신,
    // "조회 시작"을 누른 시점에 실행 로그에 진행상황이 보이도록
    // startCrawl()에서 소비한다(사용자 요청: "기다리고 있다가 조회시작을
    // 누르면 진행되게하던가"). URL로 들고 있어야 사건번호 중복 문제가
    // 없다(2026-08-03).
    this.pendingSkipCrawlResaleLinks = skippedEntries
      .map((e) => e.url)
      .filter((url): url is string => Boolean(url));

    if (naverRefresh > 0) {
      this.appendLog(
        "info",
        `네이버 미수집 ${naverRefresh}건 포함 (입찰기일 미도래)`,
      );
    }
    // 중복 제외 건수는 아래 최종 요약 로그("탱크 N건 → 작업목록 N건 ...")에
    // 함께 표시되므로 여기서 별도로 반복하지 않는다(로그 중복 방지).

    let finalUrls = urls;
    let mergeDeduped = 0;
    if (dto.clear === false && this.localStatus.urls.length > 0) {
      const merged = filterCollectedUrls(
        [...this.localStatus.urls, ...urls],
        linkExistingMap,
      );
      finalUrls = merged.urls;
      mergeDeduped = merged.deduped;
      if (mergeDeduped > 0) {
        this.appendLog("info", `기존 목록과 병합 중복 ${mergeDeduped}건 제외`);
      }
    }

    const excludedParts: string[] = [];
    if (excluded > 0) excludedParts.push(`DB중복·입찰기일 미도래 ${excluded}건`);
    if (deduped > 0) excludedParts.push(`목록 내 중복 ${deduped}건`);
    this.appendLog(
      "info",
      `탱크 ${rawUrls.length}건 → 작업목록 ${finalUrls.length}건` +
        (excludedParts.length > 0 ? ` (${excludedParts.join(", ")} 제외)` : ""),
    );

    this.localStatus.urls = finalUrls;
    this.localStatus.total = finalUrls.length;
    this.localStatus.completed = 0;
    this.localStatus.preset = dto.preset;

    // /urls는 v1(Selenium) 워커가 자기 프로세스 안에 조회 대상 URL 목록을
    // 들고 있기 위한 엔드포인트다. v3(server_v3.py, 무상태 HTTPX)는 이
    // 라우트 자체가 없다 — startCrawl이 URL 목록을 NestJS(localStatus.urls)
    // 에서 직접 받아 워커에 넘기므로 v3에서는 애초에 필요 없다. v3에서
    // 이 호출을 그대로 보내면 워커가 404("not found")를 반환해 collectUrls
    // 전체가 실패로 처리되고 있었다(실측, 2026-07-20).
    if (version !== "v3" && (await this.isWorkerHealthy())) {
      await this.workerFetch("/urls", {
        method: "POST",
        body: JSON.stringify({ urls: finalUrls }),
      });
    }

    await this.syncWorkerStatus();
    return {
      ...result,
      urls: finalUrls,
      rawCount: rawUrls.length,
      excluded,
      deduped: deduped + mergeDeduped,
      naverRefresh,
    };
  }

  async loadLinksFromExcel(buffer: Buffer) {
    const links = this.auctionsService.extractLinksFromExcel(buffer);
    const entries: CrawlerUrlEntry[] = links.map((link) => ({
      label: link,
      url: link,
    }));

    this.localStatus.urls.push(...entries);
    this.localStatus.total = this.localStatus.urls.length;

    if (await this.isWorkerHealthy()) {
      await this.workerFetch("/urls", {
        method: "POST",
        body: JSON.stringify({ urls: this.localStatus.urls }),
      });
    }

    this.appendLog("info", `엑셀에서 ${links.length}건 URL을 불러왔습니다.`);
    return { urls: this.localStatus.urls, imported: links.length };
  }

  async manageUrls(dto: ManageUrlsDto) {
    if (dto.action === "clear") {
      this.localStatus.urls = [];
      this.localStatus.total = 0;
      this.localStatus.completed = 0;
    } else if (dto.action === "load" && dto.urls?.length) {
      this.localStatus.urls.push(...dto.urls);
      this.localStatus.total = this.localStatus.urls.length;
    } else if (dto.action === "add" && dto.url?.trim()) {
      const url = dto.url.trim();
      this.localStatus.urls.push({ label: url, url });
      this.localStatus.total = this.localStatus.urls.length;
    } else if (dto.action === "remove" && dto.indices?.length) {
      const removeSet = new Set(dto.indices);
      this.localStatus.urls = this.localStatus.urls.filter(
        (_, index) => !removeSet.has(index),
      );
      this.localStatus.total = this.localStatus.urls.length;
    }

    if (await this.isWorkerHealthy()) {
      await this.workerFetch("/urls", {
        method: "POST",
        body: JSON.stringify({
          urls: this.localStatus.urls,
        }),
      });
    }

    return { urls: this.localStatus.urls };
  }

  private kstDateDots(): string {
    const k = nowPartsInKst();
    return `${k.year}.${String(k.month).padStart(2, "0")}.${String(k.date).padStart(2, "0")}`;
  }

  private readonly tenantRefreshCooldown = new Map<string, number>();
  private tenantRefreshTimes: number[] = [];

  /** 물건 상세를 연 사용자가 임차인·점유 현황이 비어 있는 물건을 열었을 때 그 물건만 다시 조회한다(사용자 요청 2026-10-30).
   * 누구나 열 수 있는 상세 화면에서 호출되므로 남용을 막는다: 같은 물건은 6시간에 한 번, 전체는 시간당 30건,
   * 다른 조회가 진행 중이면 건너뛴다. 현황이 이미 있거나 아직 안 올라왔으면 아무것도 바꾸지 않는다. */
  async refreshTenantForAuction(
    auctionId: string,
    username: string,
  ): Promise<{ started: boolean; reason?: "already_has" | "not_found" | "cooldown" | "rate_limited" | "busy" | "no_link" | "error" }> {
    const [auction] = await this.auctionsService.findByIds([auctionId], true, true);
    if (!auction) return { started: false, reason: "not_found" };
    const detail = String(auction.tenantDetail ?? "").trim();
    const tenantPending = detail === "" || detail === "-" || detail === "없음" || detail === "값없음";
    // 입찰일이 지났는데 아직 "변경"인 물건은 상세를 열 때 한 번 다시 조회해 상태가 바뀌었는지 확인한다(사용자 요청 2026-11-02).
    const changedStale = String(auction.caseState ?? "").trim() === "변경" && String(auction.bidDate ?? "").replace(/-/g, ".") < this.kstDateDots();
    if (!tenantPending && !changedStale) return { started: false, reason: "already_has" };
    const link = String(auction.link ?? "").trim();
    if (!link) return { started: false, reason: "no_link" };
    const now = Date.now();
    const last = this.tenantRefreshCooldown.get(auctionId);
    if (last != null && now - last < 6 * 60 * 60 * 1000) return { started: false, reason: "cooldown" };
    this.tenantRefreshTimes = this.tenantRefreshTimes.filter((t) => now - t < 60 * 60 * 1000);
    if (this.tenantRefreshTimes.length >= 30) return { started: false, reason: "rate_limited" };
    if (this.jobRunning) return { started: false, reason: "busy" };
    this.tenantRefreshCooldown.set(auctionId, now);
    this.tenantRefreshTimes.push(now);
    try {
      await this.startCrawl({ urls: [link], crawlerVersion: "v3" }, `${username}(임차현황 자동조회)`);
      return { started: true };
    } catch (error) {
      // 크롤러가 꺼져 있거나 다른 조회가 막 시작된 경우 — 다음에 다시 시도할 수 있게 쿨다운을 되돌린다.
      this.tenantRefreshCooldown.delete(auctionId);
      this.tenantRefreshTimes.pop();
      this.appendLog("warn", `[임차현황 자동조회] 시작하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
      return { started: false, reason: "error" };
    }
  }

  async startCrawl(dto: StartCrawlDto, submittedBy: string) {
    const version = dto.crawlerVersion ?? "v1";
    // v3(완전 HTTPX)는 브라우저(Selenium 워커)를 전혀 쓰지 않으므로
    // 관리자 PC의 Chrome 워커 연결·로그인 상태를 확인할 필요가 없다.
    // 워커 프로세스(runner.py serve) 자체는 여전히 필요하므로 ensureWorker는
    // 유지하되, 브라우저 준비 여부를 요구하는 로그인 확인만 건너뛴다.
    if (version !== "v3") {
      await this.ensureCrawlerLoggedIn(submittedBy);
    }
    await this.ensureWorker();
    const urls =
      dto.urls ??
      this.localStatus.urls.map((entry) => entry.url);

    if (urls.length === 0) {
      throw new ServiceUnavailableException("조회할 URL이 없습니다.");
    }

    this.localStatus.repeatAfterCollect = Boolean(dto.repeatAfterCollect);
    this.localStatus.created = 0;
    this.localStatus.updated = 0;
    this.localStatus.failed = 0;
    this.localStatus.skipped = 0;
    this.localStatus.failReasons = {};
    this.importItemCount = 0;
    this.jobRunning = true;

    this.appendLog(
      "info",
      `${submittedBy}님이 조회를 시작합니다 (총 ${urls.length}건).`,
    );

    // 조회(상세 크롤링)와 별개로, "주소 추가" 때 이미 DB에 있어 제외됐던
    // 물건들의 매도분석을 여기서 같이 돌린다(크롤링 흐름을 막지 않도록
    // await하지 않음). 사용자가 "매도분석" 체크박스를 켠 경우에만 실행 —
    // 매번 자동으로 돌리면 진행물건 조회 때도 수천 건이 매번 재매칭되는
    // 낭비가 발생함(사용자 지적, 2026-08-01).
    //
    // "요청한 N건 중 몇 건이 매칭됐다"를 하나로 보여주기 위해(사용자 요청,
    // 2026-08-03), 크롤링이 필요한 물건(urls.length)과 건너뛴 물건
    // (pendingSkipCrawlResaleLinks.length)을 합쳐 totalRequested로 미리
    // 잡아두고, 크롤링된 물건은 importItem 콜백에서, 건너뛴 물건은 여기서
    // 바로 같은 카운터에 결과를 채워 넣는다.
    //
    // 매도분석은 DB 저장(크롤링)과 별개로 끝날 때까지 독립적으로 돌아가야
    // 한다(사용자 요청, 2026-08-03) — 이전 실행이 아직 안 끝났는데
    // "조회 시작"을 또 누르면 여기서 무조건 새 객체로 덮어써버려서, 이전
    // 실행에서 아직 진행 중이던(백그라운드에서 여전히 도는) 항목들의
    // 결과가 이 새 객체에 잘못 합산되거나 통째로 유실되는 버그가 있었다
    // (실측: 552건 실행 도중 소규모 추가 실행을 걸었더니 진행률이 19건에서
    // "멈춘 것처럼" 보임 — 실제로는 이전 실행 진행분이 사라진 것).
    // 이전 실행이 아직 끝나지 않았으면(processed < totalRequested) 새로
    // 만들지 않고 총 요청 건수만 늘려서 이어붙인다.
    if (dto.runResaleAnalysisForExisting) {
      const addedTotal = urls.length + this.pendingSkipCrawlResaleLinks.length;
      if (this.resaleRunSummary && this.resaleRunSummary.processed < this.resaleRunSummary.totalRequested) {
        this.resaleRunSummary.totalRequested += addedTotal;
      } else {
        this.resaleRunSummary = {
          totalRequested: addedTotal,
          processed: 0,
          attempted: 0,
          candidateFound: 0,
          displayed: 0,
          items: [],
        };
      }
      void this.runSkipCrawlResaleAnalysis().catch(() => {});
    } else {
      this.pendingSkipCrawlResaleLinks = [];
    }

    try {
      const {
        callbackUrl,
        callbackSecret,
        mirrorCallbackUrl,
        mirrorCallbackSecret,
      } = this.dualWriteConfig();
      const mirror = this.mirrorCallbackConfig();
      if (this.isRemoteWorkerMode()) {
        this.appendLog("info", "DB 적재: 운영(Railway)");
        if (mirror) {
          this.appendLog("info", `로컬 mirror: ${mirror.callbackUrl}`);
        }
      } else {
        this.appendLog("info", `DB 적재: 로컬${mirror ? " + 운영" : ""}`);
        if (mirror) {
          this.appendLog("info", `운영 mirror: ${mirror.callbackUrl}`);
        }
      }

      const version = dto.crawlerVersion ?? "v1";
      const path =
        version === "v3"
          ? "/crawl/start-v3"
          : version === "v2"
            ? "/crawl/start-v2"
            : "/crawl/start";
      // v3(HTTPX)가 기본 경로이므로 평소에는 굳이 표시하지 않고, 예전
      // Selenium 경로(v1)를 쓸 때만 눈에 띄게 알린다.
      if (version === "v1") {
        this.appendLog("info", "실행 경로: Selenium(브라우저 사용)");
      }

      // v2/v3(HTTPX 기반 경로)는 자체 세션으로 로그인하므로 Selenium
      // 자격증명(userId/password)을 보내지 않는다. mirror 콜백은 세 경로 모두 동일하게 지원.
      const body =
        version === "v1"
          ? {
              urls,
              callbackUrl,
              callbackSecret,
              mirrorCallbackUrl,
              mirrorCallbackSecret,
              ...this.crawlerCredentialBody(),
            }
          : { urls, callbackUrl, callbackSecret };

      const result = await this.workerFetch<{ ok: boolean; message?: string }>(
        path,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      );
      if (result.message) this.appendLog("info", result.message);
      await this.syncWorkerStatus();
      return result;
    } catch (error) {
      this.jobRunning = false;
      await this.syncWorkerStatus();
      throw error;
    }
  }

  async stopCrawl(submittedBy: string) {
    this.appendLog("info", `${submittedBy}님이 작업 중단을 요청했습니다.`);
    try {
      await this.workerFetch("/crawl/stop", {
        method: "POST",
        body: "{}",
      });
    } catch (error) {
      this.appendLog(
        "warn",
        `워커 중단 요청 실패: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
    this.localStatus.phase = "stopped";
    this.jobRunning = false;
    await this.syncWorkerStatus();
    return { ok: true };
  }

  async restartWorker(submittedBy: string) {
    if (this.isRemoteWorkerMode()) {
      this.appendLog(
        "info",
        `${submittedBy}님이 관리자 PC 크롤러 워커 재연결을 시도합니다.`,
      );
      await this.ensureRemoteWorker();
      this.appendLog("info", "관리자 PC 크롤러 워커에 연결되었습니다.");
      return { ok: true };
    }

    this.appendLog("info", `${submittedBy}님이 크롤러 워커 재시작을 요청했습니다.`);
    await this.stopWorker();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await this.ensureWorker();
    return { ok: true };
  }

  /** 크롤링 필요 여부와 무관하게 이 실행의 매도분석 결과를 하나의
   * 카운터에 합산한다 — importItem 콜백(크롤링된 물건)과
   * runSkipCrawlResaleAnalysis(건너뛴 물건) 양쪽에서 공통으로 호출
   * (사용자 요청, 2026-08-03: "241건 중 몇 개가 매칭되었다"를 하나로). */
  private recordResaleOutcome(
    auction: { auctionNo: string; address: string },
    result: { attempted: boolean; candidateFound: boolean; displayed: boolean; score: number | null; tier: string | null },
  ): void {
    if (!this.resaleRunSummary) return;
    if (result.attempted) {
      this.resaleRunSummary.attempted += 1;
      if (result.candidateFound) this.resaleRunSummary.candidateFound += 1;
      if (result.displayed) this.resaleRunSummary.displayed += 1;
      this.resaleRunSummary.items.push({
        auctionNo: auction.auctionNo,
        address: auction.address,
        score: result.score,
        tier: result.tier,
        displayed: result.displayed,
      });
    }
    this.markResaleProcessed();
  }

  /** 요청한 건 중 하나를 "검토 끝"으로 표시한다(실제 분석을 시도했든,
   * 완납일이 없어 스킵했든 상관없이) — processed가 totalRequested에
   * 도달하는 순간이 곧 "이번 매도분석이 100% 끝났다"는 정확한 신호다.
   * 진행 중에는 20건마다, 다 끝나면 반드시 로그를 남겨 실행 로그에서
   * 그냥 DB 저장 로그만 보이지 않고 매도분석 진행 상황도 보이게 한다
   * (사용자 요청, 2026-08-03). */
  private markResaleProcessed(): void {
    if (!this.resaleRunSummary) return;
    this.resaleRunSummary.processed += 1;
    const { processed, totalRequested, attempted, candidateFound, displayed } = this.resaleRunSummary;
    if (processed < totalRequested && processed % 20 === 0) {
      this.appendLog(
        "info",
        `[매도분석] 진행 중 ${processed}/${totalRequested}건 (분석시도 ${attempted}건 · 후보 ${candidateFound}건 · 확정 ${displayed}건)`,
      );
    }
    if (processed >= totalRequested) {
      this.appendLog(
        "info",
        `[매도분석] 전체 완료(${totalRequested}건 검토, 분석시도 ${attempted}건) — 매도 건수는 ${displayed}건입니다(QA 후보 포함 ${candidateFound}건)`,
      );
    }
  }

  getResaleRunSummary() {
    return this.resaleRunSummary;
  }

  /** "조회 시작"을 누른 시점에, 그전 "주소 추가"에서 이미 DB에 있어
   * 작업목록에서 제외됐던 물건들을 매도분석한다(재크롤링 없이 기존 DB
   * 정보만 사용). URL로 정확히 찾아 사건번호 중복 문제를 피한다
   * (2026-08-03). 실행 로그에 진행상황을 남겨 "돌아가고 있다"는 게
   * 눈에 보이게 한다(사용자 요청, 2026-08-01). */
  private async runSkipCrawlResaleAnalysis(): Promise<void> {
    const links = this.pendingSkipCrawlResaleLinks;
    this.pendingSkipCrawlResaleLinks = [];
    if (links.length === 0) return;

    const existing = await this.auctionsService.findByLinks(links);
    // 링크로도 못 찾은 물건(정상적으로는 거의 없어야 함)은 더 분석할 방법이
    // 없으니 즉시 "검토 끝"으로 표시해 processed가 totalRequested에
    // 영원히 못 도달하는 일이 없게 한다.
    for (let i = 0; i < links.length - existing.length; i++) {
      this.markResaleProcessed();
    }
    if (existing.length === 0) return;

    this.appendLog(
      "info",
      `[매도분석] 이미 DB에 있던 ${existing.length}건 확인 시작(재크롤링 없이 기존 정보로 매칭)`,
    );
    let attempted = 0;
    let candidateFound = 0;
    let displayed = 0;
    for (const auction of existing) {
      const result = await this.resaleMatchService
        .processAuctionForResale(auction)
        .catch(() => ({ attempted: false, candidateFound: false, displayed: false, score: null, tier: null }));
      this.recordResaleOutcome(auction, result);
      if (result.attempted) attempted += 1;
      if (result.candidateFound) candidateFound += 1;
      if (result.displayed) displayed += 1;
    }
    this.appendLog(
      "info",
      `[매도분석] 건너뛴 물건 완료 — 시도 ${attempted}건 / 후보 발견 ${candidateFound}건 / 매도 확정 표시 ${displayed}건`,
    );
  }

  async importItem(
    raw: Record<string, unknown>,
    submittedBy: string,
    secret: string,
    options: { mirror?: boolean } = {},
  ) {
    const expected = process.env.CRAWLER_SECRET ?? "local-crawler-secret";
    if (secret !== expected) {
      throw new ServiceUnavailableException("크롤러 인증 실패");
    }

    const dto = mapCrawledItem(raw);
    const label = String(dto.auctionNo || dto.address || "?").trim();

    // 몇 번째 물건을 처리 중인지 로그에서 바로 알아볼 수 있도록, 콜백이
    // 들어올 때마다 순번을 매긴다(mirror 콜백은 원본과 중복 집계되므로
    // 제외). localStatus.completed는 워커 폴링(syncWorkerStatus)이 주기적
    // 으로 덮어쓰므로 여기 쓰면 값이 튄다 — 이 카운터 전용 필드를 따로
    // 둔다. 워커 이벤트를 그대로 로그에 복사하지 않기로 한 뒤로 이 콜백이
    // 유일한 물건별 로그 지점이라, 여기서 순번을 붙여야 한다(사용자 요청,
    // 2026-07-20).
    const progressPrefix = options.mirror
      ? ""
      : `[${++this.importItemCount}/${this.localStatus.total || "?"}] `;

    const result = await this.auctionsService.importCrawledItem(
      dto,
      submittedBy || "crawler",
    );

    if (result.skipped) {
      const reason = (result as { reason?: string }).reason;
      if (reason === "invalid_auction_no" || reason === "invalid_address" || reason === "invalid_link") {
        if (!options.mirror) {
          const detail =
            reason === "invalid_auction_no"
              ? "경매번호 형식 오류"
              : reason === "invalid_address"
                ? "주소 없음"
                : "탱크 링크 형식 오류";
          this.appendLog("warn", `${progressPrefix}저장 스킵 (${detail}): ${label}`);
        }
      } else if ((result as { unchanged?: boolean }).unchanged) {
        // 워커(v1/v3 공통)가 보낸 콜백은 자체 이벤트("(변경 없음)" 등)로
        // 이미 진행 로그를 남기므로, 여기서 또 찍으면 같은 물건이 두 줄로
        // 나온다(실측, 2026-07-20). 워커를 거치지 않은 제출(관리자 수동
        // 엑셀 업로드 등)만 여기서 로그를 남긴다.
        const fromCrawlerWorker =
          submittedBy === "crawler" || submittedBy.startsWith("crawler-");
        if (!options.mirror && !fromCrawlerWorker) {
          // "변경 없음"이라는 문구만으로는 취하·매각처럼 종결된 물건이 왜
          // 다시 재조회 목록에 걸렸는지 알 수 없다는 피드백 — caseState
          // 기준으로 "아직 결론이 안 난 사건이라 다음 매각기일까지 계속
          // 재확인한다"는 이유를 함께 남긴다(사용자 요청, 2026-07-20).
          // 종결 상태(취하/매각/허가 등)는 CLOSED_CASE_STATES에 의해 애초에
          // 이 목록에 오르지 않으므로, 여기 도달했다면 사건이 아직
          // 진행/유찰/변경 등 살아있는 상태라는 뜻이다.
          const state = dto.caseState?.trim() || "";
          const statusLabel =
            state === "변경"
              ? "변경물건"
              : state === "유찰"
                ? "유찰(다음 기일 대기)"
                : state
                  ? `진행중(${state})`
                  : "변경 없음";
          this.appendLog(
            "info",
            `${progressPrefix}${label} (${statusLabel} — DB에 이미 있음)`,
          );
        }
      } else if (!options.mirror) {
        this.appendLog("warn", `${progressPrefix}${label} 저장 스킵 (${reason || "unknown"})`);
      }
      // 저장 자체가 스킵된 물건은 매도분석을 시도할 데이터가 없으니(또는
      // 이미 최신 상태라 변경이 없으니) 곧바로 "검토 끝"으로 표시한다.
      if (!options.mirror) this.markResaleProcessed();
      return result;
    }

    if (!options.mirror) {
      const fromCrawlerWorker =
        submittedBy === "crawler" ||
        submittedBy.startsWith("crawler-");
      if (!fromCrawlerWorker) {
        this.appendLog(
          "info",
          result.created
            ? `${progressPrefix}${dto.auctionNo || dto.address} 등록완료`
            : `${progressPrefix}${dto.auctionNo || dto.address} 갱신완료`,
        );
      }
    }

    if (!options.mirror) {
      if (result.created) {
        this.localStatus.created += 1;
        // 매일 작업에서 "신규 알림" 대상 관심조건을 처리 중이면 신규 물건을 모아둔다.
        // 이미 입찰일이 지난(종료된) 과거 물건은 DB에 처음 들어왔더라도 알리지 않는다 — 입찰일이 오늘 이후인 물건만.
        const bidDigits = (dto.bidDate ?? "").replace(/\D/g, "").slice(0, 8);
        const todayKst = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
        const isUpcoming = bidDigits.length === 8 && bidDigits >= todayKst;
        if (isUpcoming) this.presetNewItems?.push({
          usage: dto.usage,
          auctionNo: dto.auctionNo,
          court: dto.court,
          address: dto.address,
          bidDate: dto.bidDate,
          appraisedValue: dto.appraisedValue,
          minPrice: dto.minPrice,
          link: dto.link,
        });
      } else {
        this.localStatus.updated += 1;
      }
    }

    // 물건 데이터를 방금 수집했으니, 바로 이어서 국토부 실거래가로
    // 매도분석을 시도한다(주기 배치를 기다리지 않음, 사용자 요청
    // 2026-08-01: "실행되는건 물건 데이터 수집을하고 거기서 바로
    // 국토부 실거래 api돌려서 매칭시키고 다음꺼 돌리고"). 완납일이
    // 아직 없거나 조건 미충족이면 내부에서 조용히 스킵된다. 크롤링
    // 흐름을 막지 않도록 절대 await하지 않는다.
    // 서울 빌라는 이어서 좌표도 채운다(재개발 구역 근처일 때만 저장, 사용자 요청 2026-10-25) —
    // "재개발물건" 탭을 열기 전에도 구역 안 경매물건이 지도에 나오게 한다.
    if (result.item && result.created && !options.mirror) {
      await this.interestAuctionAlert.enqueue(result.item).catch((e) => this.logger.error(`관심 구역 알림 대기열 저장 실패: ${e}`));
    }

    if (result.item && !options.mirror) {
      void this.auctionZoneCoord.fillIfNeeded(result.item).catch(() => {});
    }

    if (result.item && !options.mirror) {
      const item = result.item;
      void this.resaleMatchService
        .processAuctionForResale(item)
        .then((outcome) => this.recordResaleOutcome(item, outcome))
        .catch(() => {});
    }

    if (!options.mirror) {
      this.config = loadCrawlerConfig();
      const algo = this.config.algorithm;
      if (
        algo.enabled &&
        algo.telegramEnabled &&
        checkAlgorithmMatch(dto, algo)
      ) {
        const message = buildAlgorithmTelegramMessage(dto);
        void this.telegramService.send(message).then((sent) => {
          if (sent) {
            this.appendLog(
              "info",
              `텔레그램 알림: ${dto.auctionNo || dto.address}`,
            );
          }
        });
      }
    }

    return result;
  }

  async importNaverId(
    raw: Record<string, unknown>,
    submittedBy: string,
    secret: string,
    options: { mirror?: boolean } = {},
  ) {
    const expected = process.env.CRAWLER_SECRET ?? "local-crawler-secret";
    if (secret !== expected) {
      throw new ServiceUnavailableException("크롤러 인증 실패");
    }

    const auctionNo = String(raw.auctionNo ?? raw.auction_no ?? "").trim();
    const naverId = String(raw.naverId ?? raw.naver_id ?? "").trim();
    const result = await this.auctionsService.patchNaverIdOnly(
      auctionNo,
      naverId,
      submittedBy || "crawler-naver-backfill",
    );

    if (result.updated && !options.mirror) {
      this.localStatus.updated += 1;
      this.appendLog(
        "info",
        `[네이버ID] ${auctionNo} → ${naverId}`,
      );
    }

    return result;
  }

  async listMissingSharedArea() {
    return this.auctionsService.listMissingSharedArea();
  }

  async listMissingOfficialLandPrice() {
    return this.auctionsService.listMissingOfficialLandPrice();
  }

  async importOfficialLandPrice(
    raw: Record<string, unknown>,
    submittedBy: string,
    secret: string,
  ) {
    const expected = process.env.CRAWLER_SECRET ?? "local-crawler-secret";
    if (secret !== expected) {
      throw new ServiceUnavailableException("크롤러 인증 실패");
    }

    const link = String(raw.link ?? "").trim();
    const officialLandPrice = Number(raw.officialLandPrice ?? 0) || 0;
    const specialNote = String(raw.specialNote ?? "").trim();
    const result = await this.auctionsService.patchLandPriceAndNoteOnly(
      link,
      officialLandPrice,
      specialNote,
      submittedBy || "crawler-land-price-backfill",
    );

    if (result.updated) {
      this.appendLog(
        "info",
        `[공시가/특이사항] ${link} → ${officialLandPrice.toLocaleString("ko-KR")}원 / ${specialNote || "-"}`,
      );
    }

    return result;
  }

  async importSharedArea(
    raw: Record<string, unknown>,
    submittedBy: string,
    secret: string,
  ) {
    const expected = process.env.CRAWLER_SECRET ?? "local-crawler-secret";
    if (secret !== expected) {
      throw new ServiceUnavailableException("크롤러 인증 실패");
    }

    const link = String(raw.link ?? "").trim();
    const sharedArea = String(raw.sharedArea ?? "").trim();
    const result = await this.auctionsService.patchSharedAreaOnly(
      link,
      sharedArea,
      submittedBy || "crawler-shared-area-backfill",
    );

    if (result.updated) {
      this.appendLog("info", `[공용면적] ${link} → ${sharedArea}㎡`);
    }

    return result;
  }

  async backfillNaverIds(submittedBy: string) {
    await this.ensureCrawlerLoggedIn(submittedBy);
    await this.ensureWorker();

    const items = await this.auctionsService.listMissingNaverId();
    if (items.length === 0) {
      return {
        ok: true,
        message: "네이버 ID가 필요한 물건이 없습니다.",
        total: 0,
      };
    }

    this.localStatus.created = 0;
    this.localStatus.updated = 0;
    this.jobRunning = true;

    this.appendLog(
      "info",
      `${submittedBy}님이 네이버 ID 수집을 시작합니다 (총 ${items.length}건).`,
    );

    const { callbackUrl, callbackSecret, mirrorCallbackUrl, mirrorCallbackSecret } =
      this.dualWriteConfig();

    const result = await this.workerFetch<{ ok: boolean; message?: string }>(
      "/crawl/backfill-naver-id",
      {
        method: "POST",
        body: JSON.stringify({
          items,
          callbackUrl,
          callbackSecret,
          mirrorCallbackUrl,
          mirrorCallbackSecret,
        }),
      },
    );
    if (result.message) this.appendLog("info", result.message);
    await this.syncWorkerStatus();
    return { ...result, total: items.length };
  }

  // v3(HTTPX) 네이버 호가/실거래 상세 포맷 수정(2026-07-17) 이후, 그 전에
  // 이미 v3로 수집돼 옛 포맷으로 저장된 물건들을 새 포맷으로 재수집하는
  // 1회성 백필. sinceHours 시간 내 생성/갱신된 물건만 대상으로 한다 —
  // DB에 크롤러 버전을 구분하는 컬럼이 없어 정확히 v3만 골라낼 수는
  // 없으므로(v1으로 방금 수집된 물건도 섞일 수 있음), 범위를 좁게
  // 잡는다. v1 물건이 섞여도 재조회 자체는 안전(콜백이 기존 레코드를
  // 갱신할 뿐 새로 만들지 않음).
  async backfillTodayNaverFormat(submittedBy: string, sinceHours = 24) {
    await this.checkTankLoginV3(submittedBy);
    await this.ensureWorker();

    const items = await this.auctionsService.listRecentlyUpdatedLinks(sinceHours);
    if (items.length === 0) {
      return { ok: true, message: "최근 수집된 물건이 없습니다.", total: 0 };
    }

    this.appendLog(
      "info",
      `${submittedBy}님이 최근 ${sinceHours}시간 내 물건 ${items.length}건을 새 네이버 포맷으로 재수집합니다.`,
    );

    return this.startCrawl(
      {
        urls: items.map((item) => item.link),
        crawlerVersion: "v3",
      },
      submittedBy,
    );
  }

  private schedulerRunning = false;

  /** startCrawl()은 워커에 "조회를 시작해라"는 요청만 보내고 바로 리턴한다
   * (실제 크롤링은 워커 안에서 백그라운드 스레드로 진행). 매일 작업이
   * 관심조건을 순서대로 처리하려면 한 조회가 완전히 끝난 뒤에 다음으로
   * 넘어가야 하는데, 이 대기가 없으면 이전 조회가 진행 중인 상태에서 다음
   * 관심조건의 목록조회/조회 요청이 같은 워커에 겹쳐 들어가 서로 충돌한다
   * (실측: 진행률 36%인 상태에서 다음 관심조건이 곧바로 시작되어 "not
   * found"로 실패, 2026-07-20). syncWorkerStatus()로 워커 phase가
   * idle/stopped/error가 될 때까지 폴링해서 기다린다. */
  // 대기 상한 90분: 당일물건 조회(오늘 입찰·과거 입찰·임차현황 대기 물건)가 800건을 넘으면 30분을 넘겨, 대기를 포기한 뒤 바로 다음
  // 관심조건을 시작해 "이미 조회가 진행 중입니다"로 실패했다(2026-11-02 매일 작업 알림). 한 건 약 2.4초라 90분이면 충분하다.
  private async waitForCrawlIdle(timeoutMs = 90 * 60_000): Promise<boolean> {
    const start = Date.now();
    while (this.jobRunning || this.localStatus.phase === "crawling") {
      if (Date.now() - start > timeoutMs) {
        this.appendLog("warn", "조회 완료 대기 시간 초과 — 다음 관심조건으로 진행합니다.");
        return true; // 시간 초과(텔레그램 결과 알림에 표시)
      }
      await this.syncWorkerStatus();
      if (!this.jobRunning && this.localStatus.phase !== "crawling") break;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    return false;
  }

  /** 매일 작업 중 "신규 알림" 관심조건을 처리하는 동안만 배열이 채워진다(아니면 null). */
  private presetNewItems: DailyNewItem[] | null = null;

  private async runStatusSweep(): Promise<DailyJobPresetResult> {
    const label = "취하·변경 점검";
    try {
      await this.ensureWorker();
      const res = await this.workerFetch<{ items: ListStatusItem[]; requests: number; truncated: boolean }>(
        "/status-sweep-v3",
        { method: "POST", body: "{}" },
      );
      const { changed } = await this.auctionsService.applyListStatuses(res.items ?? []);
      const total = Object.values(changed).reduce((n, v) => n + v, 0);
      const detail = Object.entries(changed).map(([k, v]) => `${k} ${v}`).join(", ");
      const warnings = [
        res.requests > STATUS_SWEEP_REQUEST_WARN ? `⚠️ 목록 요청 ${res.requests}회로 많아짐` : "",
        res.truncated ? "⚠️ 페이지 상한 초과, 일부 미확인" : "",
      ].filter(Boolean);
      const note = [`목록 요청 ${res.requests}회, 목록 ${res.items?.length ?? 0}건`, detail, ...warnings].filter(Boolean).join(" · ");
      this.appendLog(warnings.length ? "warn" : "info", `[매일작업] ${label}: 상태 갱신 ${total}건 (${note})`);
      return { label, created: 0, updated: total, note };
    } catch (error) {
      const message = error instanceof Error ? error.message : "알 수 없는 오류";
      this.appendLog("error", `[매일작업] ${label} 실패: ${message}`);
      return { label, created: 0, updated: 0, error: message };
    }
  }

  /** 신규 알림 관심조건의 조회가 끝났을 때, 새로 등록된 물건을 텔레그램으로 알린다. */
  private notifyPresetNewItems(label: string) {
    const items = this.presetNewItems ?? [];
    this.presetNewItems = null;
    if (items.length === 0) return;
    try {
      this.notifyDailyJob(buildPresetNewItemsMessage(label, items));
    } catch (e) {
      this.logger.warn(`신규 물건 텔레그램 알림 생성 실패: ${e}`);
    }
  }

  /** 매일 작업 알림(텔레그램, 기존 코치픽 알림 채널 TELEGRAM_CHAT_ID) — 전송 실패가 작업을 막지 않는다. */
  private notifyDailyJob(text: string) {
    void this.telegramService.send(text).catch(() => undefined);
  }

  private lastSkipNotifyKey = "";

  /** 설정한 시각(정각 분)에 실행하지 못한 경우 알린다. 요일 제외(의도된 건너뜀)와 같은 분의 중복 tick은 알리지 않는다. */
  private notifyMissedRun(schedule: CrawlerConfig["schedule"], reason: "restarting" | "busy" | "no-presets") {
    const now = nowPartsInKst();
    const [hour, minute] = schedule.time.split(":");
    if (now.hour !== parseInt(hour ?? "0", 10) || now.minute !== parseInt(minute ?? "0", 10)) return;
    if ((schedule.excludeWeekdays ?? []).includes(now.weekday)) return;
    if (!schedule.repeatDaily && schedule.oneTimeCompleted) return;
    const key = `${now.year}-${now.month}-${now.date}T${now.hour}:${now.minute}`;
    if (this.lastSkipNotifyKey === key) return;
    this.lastSkipNotifyKey = key;
    this.notifyDailyJob(buildDailyJobSkipMessage(reason, schedule.time));
  }

  private async tickScheduler() {
    this.config = loadCrawlerConfig();
    const schedule = this.config.schedule;
    // 이미 이 분(tick)에 실행을 시작한 경우(lastTickKey)는 제외하고, 다른 작업 때문에 예약 시각을 놓친 경우만 알린다.
    if (schedule.enabled && (this.jobRunning || this.schedulerRunning)) {
      const n = nowPartsInKst();
      const k = `${n.year}-${String(n.month).padStart(2, "0")}-${String(n.date).padStart(2, "0")}T${String(n.hour).padStart(2, "0")}:${String(n.minute).padStart(2, "0")}`;
      if (this.lastTickKey !== k) this.notifyMissedRun(schedule, "busy");
    }
    if (!schedule.enabled || this.jobRunning || this.schedulerRunning) return;

    if (!schedule.repeatDaily && schedule.oneTimeCompleted) return;

    const now = nowPartsInKst();
    const runDateLabel = `${now.year}.${String(now.month).padStart(2, "0")}.${String(now.date).padStart(2, "0")}`;
    const [hour, minute] = schedule.time.split(":");
    const isScheduledMinute =
      now.hour === parseInt(hour ?? "0", 10) &&
      now.minute === parseInt(minute ?? "0", 10);

    if (Date.now() < this.schedulerReadyAt) {
      // 예약 시각이 됐는데도 아무 로그 없이 조용히 건너뛰면, 사용자가
      // "왜 예약이 안 도는지" 알 방법이 없다 — 재배포 직후 안전장치로
      // 스킵됐다는 사실을 반드시 로그에 남긴다(사용자 요청, 2026-07-20).
      if (isScheduledMinute) {
        const remainSec = Math.ceil((this.schedulerReadyAt - Date.now()) / 1000);
        this.notifyMissedRun(schedule, "restarting");
        this.appendLog(
          "warn",
          `[매일작업] 서버가 방금 재시작되어 준비 중입니다 — 약 ${remainSec}초 뒤 다음 정각(분)에 자동으로 실행됩니다. 지금 실행이 건너뛰어진 게 아니라 잠시 지연된 것입니다.`,
        );
      }
      return;
    }

    if (!isScheduledMinute) {
      return;
    }

    const excludeWeekdays = schedule.excludeWeekdays ?? [];
    if (excludeWeekdays.includes(now.weekday)) {
      const weekdayLabel = ["일", "월", "화", "수", "목", "금", "토"][now.weekday];
      // "매일 작업 실행 로그" 패널은 scheduler=true로 남긴 로그만 걸러 보여준다
      // (entry.scheduler 필터) — 요일 제외로 건너뛰었다는 사실도 사용자가 그
      // 패널에서 바로 확인할 수 있어야 하므로, 이 한 줄만 잠깐 스케줄러
      // 실행 중 플래그를 세워 남긴다.
      this.schedulerRunning = true;
      this.appendLog(
        "info",
        `[매일작업] 오늘(${weekdayLabel}요일)은 제외 요일로 설정되어 있어 실행을 건너뜁니다.`,
      );
      this.schedulerRunning = false;
      return;
    }

    // "오늘 이미 실행했으면 하루 동안 재실행 안 함" 게이트는 사용자 요청으로
    // 제거했다 — 관심조건을 재조회하고 싶을 때 시간을 그대로 두고 다시
    // 저장해도(또는 시간을 바꿔도) 항상 그 시각에 실행되어야 한다(2026-07-20).
    // 같은 1분(tick) 안에서의 중복 실행만 dateKey로 막는다 — setInterval이
    // 60초 주기라 정상적으로는 같은 분에 두 번 걸릴 일이 없지만, 재배포
    // 겹침 등으로 같은 분에 두 번째 tick이 도는 경우를 막기 위함이다.
    const dateKey = `${now.year}-${String(now.month).padStart(2, "0")}-${String(now.date).padStart(2, "0")}T${String(now.hour).padStart(2, "0")}:${String(now.minute).padStart(2, "0")}`;
    if (this.lastTickKey === dateKey) return;
    this.lastTickKey = dateKey;

    // presets(배열)가 비어있으면 매일 작업 자체를 실행할 이유가 없다.
    // 예전 단일 preset 필드로의 폴백(["현재"])은 존재하지 않는 프리셋을
    // 실행하려다 매번 실패만 남기므로 더 이상 하지 않는다(실측, 2026-07-20).
    const presetList = schedule.presets ?? [];

    // appendLog가 이 로그부터 scheduler=true로 남기도록, 실행 로직보다
    // 먼저 스케줄러 실행 중 플래그를 세운다 — "예약 작업 시작" 로그도
    // 매일 작업 실행 로그 패널에 반드시 포함되어야 한다.
    this.schedulerRunning = true;

    if (presetList.length === 0) {
      this.appendLog("warn", "[매일작업] 관심조건이 없어 실행을 건너뜁니다.");
      this.notifyMissedRun(schedule, "no-presets");
      this.schedulerRunning = false;
      return;
    }
    // 관심조건 목록은 각 항목이 [관심조건] 로그로 곧이어 나오므로 여기서는
    // 시작 시각만 짧게 남긴다(장황한 나열 방지).
    this.appendLog(
      "info",
      `예약 작업 시작 ${now.year}.${String(now.month).padStart(2, "0")}.${String(now.date).padStart(2, "0")} ${String(now.hour).padStart(2, "0")}:${String(now.minute).padStart(2, "0")}`,
    );

    // 매일 예약 작업은 항상 v3(HTTPX, 브라우저 없음·서버 자체 실행)로 돈다.
    // v1/v2는 관리자 PC의 Chrome 워커가 켜져 있어야 동작하는데, 새벽·야간
    // 자동 실행 시점엔 그걸 보장할 수 없다. schedule.crawlerVersion이
    // undefined(과거 설정)여도 v1으로 폴백하지 않고 v3로 강제한다 — v1
    // 폴백 시 v3 전용 워커엔 없는 /session 호출로 즉시 실패했었다
    // (실측, 2026-07-19).
    const scheduleCrawlerVersion = schedule.crawlerVersion ?? "v3";

    // 텔레그램 결과 알림용 — 관심조건별 신규/갱신 건수는 조회가 끝날 때마다 localStatus에서 읽어 모은다
    // (localStatus 카운터는 다음 관심조건 시작 때 리셋되므로 그 전에 기록해야 한다).
    const jobStartedAt = Date.now();
    const presetResults: DailyJobPresetResult[] = [];
    let fatalError: string | null = null;

    try {
      if (scheduleCrawlerVersion !== "v3") {
        await this.ensureCrawlerLoggedIn("scheduler");
      }

      for (const preset of presetList) {
        const presetLabel =
          preset === TODAY_BID_DATE_PRESET_ID ? TODAY_BID_DATE_PRESET_LABEL : preset;
        // 관심조건 이름은 여기서 한 번만 로그에 남긴다 — 이후 이 관심조건
        // 처리 중 남는 진행 로그(수집 시작, 로그인 확인, 완료/실패 등)에는
        // 이름을 반복하지 않고 내용만 표시해 로그가 장황해지지 않게 한다.
        this.appendLog("info", `[관심조건] ${presetLabel}`);
        // "신규 알림"을 켠 관심조건이면 이 조건으로 새로 등록되는 물건을 모은다.
        this.presetNewItems =
          preset !== TODAY_BID_DATE_PRESET_ID && (schedule.alertPresets ?? []).includes(preset) ? [] : null;

        if (preset === TODAY_BID_DATE_PRESET_ID) {
          // 입찰일 전에 취하·변경된 물건을 목록만으로 먼저 반영한다(실패해도 당일물건 조회는 계속).
          if (scheduleCrawlerVersion === "v3") presetResults.push(await this.runStatusSweep());
          try {
            const todayLinks = await this.auctionsService.listTodayBidDateLinks();
            // 임차인·점유 현황이 아직 안 올라온 입찰 예정 물건도 같이 재조회한다(채워지면 다음부터 목록에서 빠진다).
            const tenantPending = await this.auctionsService.listTenantPendingLinks(TENANT_PENDING_DAILY_LIMIT);
            const todaySet = new Set(todayLinks.map((item) => item.link));
            const extraTenant = tenantPending.filter((item) => !todaySet.has(item.link));
            if (extraTenant.length > 0) {
              this.appendLog("info", `[매일작업] 임차인·점유 현황 대기 ${extraTenant.length}건 포함 (입찰일 가까운 순, 최대 ${TENANT_PENDING_DAILY_LIMIT}건)`);
            }
            // 관심물건(진행 중)은 기일 전 변경·취하도 알림이 가도록 함께 재조회한다.
            const favoritePending = await this.auctionsService.listFavoritePendingLinks(FAVORITE_PENDING_DAILY_LIMIT);
            const pickedSet = new Set([...todayLinks, ...extraTenant].map((item) => item.link));
            const extraFavorite = favoritePending.filter((item) => !pickedSet.has(item.link));
            if (extraFavorite.length > 0) {
              this.appendLog("info", `[매일작업] 진행 중 관심물건 ${extraFavorite.length}건 포함`);
            }
            const links = [...todayLinks, ...extraTenant, ...extraFavorite];
            if (links.length === 0) {
              this.appendLog("info", "[매일작업] 대상 물건 없음");
              presetResults.push({ label: presetLabel, collected: 0, created: 0, updated: 0, note: "대상 물건 없음" });
            } else {
              await this.startCrawl(
                {
                  urls: links.map((item) => item.link),
                  crawlerVersion: scheduleCrawlerVersion,
                },
                "scheduler",
              );
              const timedOut = await this.waitForCrawlIdle();
              presetResults.push({
                label: presetLabel,
                collected: links.length,
                completed: this.localStatus.completed,
                failed: this.localStatus.failed,
                skipped: this.localStatus.skipped,
                failReasons: this.localStatus.failReasons,
                created: this.localStatus.created,
                updated: this.localStatus.updated,
                timedOut,
              });
              this.appendLog(
                "info",
                `[매일작업] ${runDateLabel} 완료 (${links.length}건 재조회)`,
              );
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : "알 수 없는 오류";
            this.appendLog("error", `[매일작업] 실패: ${message}`);
            presetResults.push({ label: presetLabel, created: 0, updated: 0, error: message });
          }
          continue;
        }

        try {
          // 관리자 화면의 "주소 추가" 버튼(handleAddUrls → crawlerCollectUrls)과
          // 동일하게 동작하되, v3는 "현재 화면 상태" 개념이 없어 search를
          // 반드시 명시적으로 함께 보내야 한다(화면에서는 관심조건을 선택하면
          // search state가 채워져 있는 상태로 전송됨). collectUrls 내부의
          // v1/v2 전용 "저장된 프리셋 이름으로 검색" 폴백은 v3에는 적용되지
          // 않으므로(dto.search가 없으면 바로 예외) 여기서 채워 넘긴다.
          const preferredSearch = this.listSavedSearches().find(
            (item) => item.name === preset,
          )?.search;
          if (scheduleCrawlerVersion === "v3" && !preferredSearch) {
            throw new ServiceUnavailableException(
              `저장된 관심조건 "${preset}"을 찾을 수 없습니다. 삭제되었거나 이름이 바뀌었을 수 있습니다.`,
            );
          }
          await this.collectUrls(
            {
              preset,
              clear: true,
              crawlerVersion: scheduleCrawlerVersion,
              search: preferredSearch,
            },
            "scheduler",
          );

          // 화면의 "주소 추가 후 자동으로 조회 시작" 체크와 같은 역할 — 매일
          // 작업은 수집만 하고 끝나면 의미가 없으므로 항상 수집 직후 조회까지
          // 이어간다(schedule.repeatAfterCollect 값과 무관하게 강제).
          if (this.localStatus.urls.length > 0) {
            const collected = this.localStatus.urls.length;
            await this.startCrawl(
              {
                repeatAfterCollect: true,
                crawlerVersion: scheduleCrawlerVersion,
              },
              "scheduler",
            );
            const timedOut = await this.waitForCrawlIdle();
            presetResults.push({
              label: presetLabel,
              collected,
              completed: this.localStatus.completed,
              failed: this.localStatus.failed,
              skipped: this.localStatus.skipped,
              failReasons: this.localStatus.failReasons,
              created: this.localStatus.created,
              updated: this.localStatus.updated,
              timedOut,
            });
          } else {
            this.appendLog("info", "[매일작업] 수집된 URL 없음(조회 생략)");
            presetResults.push({ label: presetLabel, collected: 0, created: 0, updated: 0, note: "수집된 URL 없음" });
          }
          this.appendLog("info", `[매일작업] ${runDateLabel} 완료`);
          this.notifyPresetNewItems(presetLabel);
        } catch (error) {
          this.presetNewItems = null;
          const message = error instanceof Error ? error.message : "알 수 없는 오류";
          this.appendLog("error", `[매일작업] 실패: ${message}`);
          presetResults.push({ label: presetLabel, created: 0, updated: 0, error: message });
          this.logger.error(
            `[tickScheduler] ${preset} 실패 상세`,
            error instanceof Error ? error.stack : String(error),
          );
        }
      }

      this.appendLog("info", "작업 완료");

      if (!schedule.repeatDaily) {
        this.updateConfig({
          schedule: {
            ...this.config.schedule,
            oneTimeCompleted: true,
            enabled: false,
          },
        });
        this.appendLog("info", "1회 예약 조회가 완료되어 예약이 해제되었습니다.");
      }
    } catch (error) {
      fatalError = error instanceof Error ? error.message : "알 수 없는 오류";
      this.appendLog("error", `예약 작업 실패: ${fatalError}`);
      this.jobRunning = false;
    } finally {
      this.schedulerRunning = false;
      // 설정한 시각의 예약 작업이 끝났음을 텔레그램으로 알린다(성공 여부 + 신규/갱신 건수).
      try {
        this.notifyDailyJob(
          buildDailyJobReport({ scheduleTime: schedule.time, startedAt: jobStartedAt, finishedAt: Date.now(), results: presetResults, fatalError }),
        );
      } catch (e) {
        this.logger.warn(`매일 작업 텔레그램 알림 생성 실패: ${e}`);
      }
    }
  }

  async getCafeStatus() {
    await this.ensureWorker();
    return this.workerFetch<Record<string, unknown>>("/cafe/status");
  }

  async getCafeCollectedUrls() {
    await this.ensureWorker();
    return this.workerFetch<{
      ok: boolean;
      cafeUrl?: string;
      collectedAt?: string | null;
      total?: number;
      urls?: Array<{ url: string; title?: string; articleId?: string }>;
    }>("/cafe/collected-urls", { method: "GET" });
  }

  async startCafeUrlCollect(
    dto: {
      cafeUrl?: string;
      maxArticles?: number;
      maxPages?: number;
      userId?: string;
      password?: string;
    },
    username: string,
  ) {
    await this.ensureWorker();
    const credentials = this.resolveNaverCredentials(dto);
    if (credentials.userId && credentials.password) {
      this.updateConfig({
        naverCredentials: {
          userId: credentials.userId,
          password: credentials.password,
        },
      });
    }
    const cafeUrl =
      dto.cafeUrl?.trim() ||
      process.env.NAVER_CAFE_URL?.trim() ||
      "https://cafe.naver.com/0113053470";

    const known = await this.cafeKnowledgeService.getKnownCafeSources(cafeUrl);

    this.appendLog(
      "info",
      `[${username}] 카페 URL 목록 수집 시작 (${cafeUrl}, 최대 ${dto.maxArticles ?? 50}건) — 기수집 ${known.articleIds.length}건 제외`,
    );

    return this.workerFetch<{ ok: boolean; message?: string }>(
      "/cafe/collect-urls/start",
      {
        method: "POST",
        body: JSON.stringify({
          cafeUrl,
          maxArticles: dto.maxArticles ?? 50,
          maxPages: dto.maxPages ?? 5,
          knownUrls: known.urls,
          knownArticleIds: known.articleIds,
          ...this.naverCredentialBody(dto),
        }),
      },
    );
  }

  private resolveNaverCredentials(dto: CrawlerLoginDto = {}) {
    this.config = loadCrawlerConfig();
    const userId =
      dto.userId?.trim() ||
      this.config.naverCredentials?.userId?.trim() ||
      process.env.NAVER_USER?.trim() ||
      "";
    const password =
      dto.password ||
      this.config.naverCredentials?.password ||
      process.env.NAVER_PASSWORD ||
      "";
    return { userId, password };
  }

  private naverCredentialBody(dto: CrawlerLoginDto = {}) {
    const credentials = this.resolveNaverCredentials(dto);
    return {
      naverUserId: credentials.userId,
      naverPassword: credentials.password,
    };
  }

  async loginCafe(dto: CrawlerLoginDto, username: string) {
    const credentials = this.resolveNaverCredentials(dto);
    if (!credentials.userId || !credentials.password) {
      throw new ServiceUnavailableException(
        "네이버 ID와 비밀번호를 입력해 주세요.",
      );
    }

    this.updateConfig({
      naverCredentials: {
        userId: credentials.userId,
        password: credentials.password,
      },
    });

    await this.ensureWorker();
    this.appendLog("info", `[${username}] 네이버 자동 로그인 시도`);
    const result = await this.workerFetch<{
      ok: boolean;
      message?: string;
      naverLoggedIn?: boolean;
      needsManualAuth?: boolean;
    }>("/cafe/login", {
      method: "POST",
      body: JSON.stringify({
        naverUserId: credentials.userId,
        naverPassword: credentials.password,
      }),
      signal: abortTimeoutSignal(200_000),
    });
    if (result.naverLoggedIn) {
      this.appendLog("info", result.message ?? "네이버 로그인 완료");
    } else if (result.needsManualAuth) {
      this.appendLog(
        "warn",
        result.message ??
          "Chrome 창에서 추가 인증을 완료한 뒤 로그인 확인을 눌러 주세요.",
      );
    } else if (result.message) {
      this.appendLog("warn", result.message);
    }
    return result;
  }

  async openCafeLogin(username: string) {
    await this.ensureWorker();
    this.appendLog("info", `[${username}] 네이버 로그인 페이지 열기`);
    return this.workerFetch<{ ok: boolean; message?: string }>(
      "/cafe/open-login",
      { method: "POST", body: "{}" },
    );
  }

  async restartCafeBrowser(username: string, navigate?: string) {
    await this.ensureWorker();
    this.appendLog("info", `[${username}] 카페 Chrome 재시작`);
    return this.workerFetch<{
      ok: boolean;
      message?: string;
      naverLoggedIn?: boolean;
      currentUrl?: string;
    }>("/cafe/browser/restart", {
      method: "POST",
      body: JSON.stringify(navigate ? { navigate } : {}),
    });
  }

  async openCafe(cafeUrl: string, username: string) {
    await this.ensureWorker();
    this.appendLog("info", `[${username}] 카페 페이지 열기: ${cafeUrl}`);
    return this.workerFetch<{ ok: boolean; message?: string; naverLoggedIn?: boolean }>(
      "/cafe/open",
      {
        method: "POST",
        body: JSON.stringify({
          cafeUrl,
          ...this.naverCredentialBody(),
        }),
      },
    );
  }

  async checkCafeLogin(username: string) {
    await this.ensureWorker();
    return this.workerFetch<{
      ok: boolean;
      naverLoggedIn?: boolean;
      message?: string;
    }>("/cafe/check-login", { method: "POST", body: "{}" });
  }

  async startCafeCrawl(
    dto: {
      cafeUrl?: string;
      maxArticles?: number;
      maxPages?: number;
      userId?: string;
      password?: string;
    },
    username: string,
  ) {
    await this.ensureWorker();
    const credentials = this.resolveNaverCredentials(dto);
    if (credentials.userId && credentials.password) {
      this.updateConfig({
        naverCredentials: {
          userId: credentials.userId,
          password: credentials.password,
        },
      });
    }
    const { callbackUrl, callbackSecret } = this.cafeCallbackConfig();
    const cafeUrl =
      dto.cafeUrl?.trim() ||
      process.env.NAVER_CAFE_URL?.trim() ||
      "https://cafe.naver.com/0113053470";

    const known = await this.cafeKnowledgeService.getKnownCafeSources(cafeUrl);
    this.appendLog(
      "info",
      `[${username}] 카페 수집 시작 (${cafeUrl}, 최대 ${dto.maxArticles ?? 30}건, ${dto.maxPages ?? 5}페이지) — 기수집 ${known.urls.length}건 URL 제외`,
    );

    return this.workerFetch<{ ok: boolean; message?: string }>(
      "/cafe/crawl/start",
      {
        method: "POST",
        body: JSON.stringify({
          cafeUrl,
          maxArticles: dto.maxArticles ?? 30,
          maxPages: dto.maxPages ?? 5,
          knownUrls: known.urls,
          knownArticleIds: known.articleIds,
          callbackUrl,
          callbackSecret,
          ...this.naverCredentialBody(),
        }),
      },
    );
  }

  async stopCafeCrawl(username: string) {
    await this.ensureWorker();
    this.appendLog("info", `[${username}] 카페 수집 중단 요청`);
    return this.workerFetch<{ ok: boolean }>("/cafe/crawl/stop", {
      method: "POST",
      body: "{}",
    });
  }

  async importCafeArticle(
    dto: {
      articleUrl: string;
      cafeUrl?: string;
      userId?: string;
      password?: string;
    },
    username: string,
  ) {
    await this.ensureWorker();
    const credentials = this.resolveNaverCredentials(dto);
    if (credentials.userId && credentials.password) {
      this.updateConfig({
        naverCredentials: {
          userId: credentials.userId,
          password: credentials.password,
        },
      });
    }
    const { callbackUrl, callbackSecret } = this.cafeCallbackConfig();
    const articleUrl = dto.articleUrl?.trim() ?? "";
    if (!articleUrl.includes("cafe.naver.com")) {
      throw new ServiceUnavailableException(
        "카페 글 URL을 입력해 주세요. (cafe.naver.com)",
      );
    }

    this.appendLog("info", `[${username}] 카페 단일 글 수집: ${articleUrl}`);

    return this.workerFetch<{ ok: boolean; message?: string }>(
      "/cafe/crawl/single",
      {
        method: "POST",
        body: JSON.stringify({
          articleUrl,
          cafeUrl:
            dto.cafeUrl?.trim() ||
            process.env.NAVER_CAFE_URL?.trim() ||
            "https://cafe.naver.com/0113053470",
          callbackUrl,
          callbackSecret,
          ...this.naverCredentialBody(),
        }),
      },
    );
  }

  async importCafePost(
    raw: Record<string, unknown>,
    submittedBy: string,
    secret: string,
  ) {
    const expected = process.env.CRAWLER_SECRET ?? "local-crawler-secret";
    if (secret !== expected) {
      throw new ServiceUnavailableException("크롤러 인증 실패");
    }

    const sourceArticleId = String(raw.sourceArticleId ?? "").trim();
    const sourceUrl = String(raw.sourceUrl ?? "").trim();
    const rawContent = String(raw.rawContent ?? "").trim();
    const markAsSkipped = Boolean(raw.markAsSkipped);

    if (markAsSkipped) {
      const result = await this.cafeKnowledgeService.importSkippedMarker({
        sourceArticleId,
        sourceUrl,
        sourceTitle: String(raw.sourceTitle ?? ""),
        sourceBoard: String(raw.sourceBoard ?? ""),
        cafeUrl: String(raw.cafeUrl ?? ""),
        rawContent,
        skipReason: String(raw.skipReason ?? raw.skip_reason ?? ""),
      });
      if (!result.skipped && "item" in result) {
        this.appendLog(
          "info",
          `카페 글 스킵 기록: ${String(raw.sourceTitle ?? sourceArticleId)}`,
        );
      }
      return result;
    }

    const result = await this.cafeKnowledgeService.importRawPost({
      sourceArticleId,
      sourceUrl,
      sourceTitle: String(raw.sourceTitle ?? ""),
      sourceBoard: String(raw.sourceBoard ?? ""),
      cafeUrl: String(raw.cafeUrl ?? ""),
      rawContent,
    });

    if (!result.skipped && "item" in result && result.item) {
      try {
        const draft = await this.cafeKnowledgeService.structureDraft(
          result.item.id,
        );
        if (draft.status === "structured") {
          this.appendLog(
            "info",
            `카페 지식 초안 정리: ${draft.title || result.item.sourceTitle}`,
          );
        } else if (draft.status === "skipped") {
          this.appendLog(
            "info",
            `카페 글 스킵(AI): ${String(raw.sourceTitle ?? sourceArticleId)} — ${draft.aiNote ?? ""}`,
          );
        }
        return { ...result, draftStatus: draft.status, draftId: draft.id };
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "AI 초안 정리 실패";
        this.appendLog("warn", `카페 AI 정리 실패: ${message}`);
        return { ...result, structureError: message };
      }
    }

    if (!result.skipped) {
      this.appendLog(
        "info",
        `카페 글 저장: ${String(raw.sourceTitle ?? sourceArticleId)}`,
      );
    }

    return result;
  }

  async syncKnowledgeDraft(raw: Record<string, unknown>, secret: string) {
    const expected = process.env.CRAWLER_SECRET ?? "local-crawler-secret";
    if (secret !== expected) {
      throw new ServiceUnavailableException("크롤러 인증 실패");
    }

    return this.cafeKnowledgeService.upsertDraftFromSync({
      sourceArticleId: String(raw.sourceArticleId ?? ""),
      sourceUrl: String(raw.sourceUrl ?? ""),
      sourceTitle: String(raw.sourceTitle ?? ""),
      sourceBoard: String(raw.sourceBoard ?? ""),
      cafeUrl: String(raw.cafeUrl ?? ""),
      rawContent: String(raw.rawContent ?? ""),
      title: String(raw.title ?? ""),
      category: String(raw.category ?? ""),
      tags: String(raw.tags ?? ""),
      content: String(raw.content ?? ""),
      aiNote: String(raw.aiNote ?? ""),
      status: (String(raw.status ?? "structured") || "structured") as KnowledgeDraftStatus,
      errorMessage:
        raw.errorMessage === null || raw.errorMessage === undefined
          ? null
          : String(raw.errorMessage),
    });
  }

  async syncKnowledge(raw: Record<string, unknown>, secret: string) {
    const expected = process.env.CRAWLER_SECRET ?? "local-crawler-secret";
    if (secret !== expected) {
      throw new ServiceUnavailableException("크롤러 인증 실패");
    }

    return this.knowledgeService.upsertKnowledgeFromSync({
      id: raw.id ? String(raw.id) : undefined,
      title: String(raw.title ?? ""),
      category: String(raw.category ?? ""),
      tags: String(raw.tags ?? ""),
      content: String(raw.content ?? ""),
      grade:
        raw.grade === undefined || raw.grade === null
          ? undefined
          : Number(raw.grade),
      active: raw.active === undefined ? true : Boolean(raw.active),
    });
  }
}
