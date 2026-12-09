export type CrawlerSearchConfig = {
  listType: "auction" | "public";
  propertyTypes: string[];
  status: string;
  appraisalMin: string;
  appraisalMax: string;
  preserveRegistryFrom: string;
  /** 보존등기 상한 연도(탱크옥션 prsvEnd, 예: "2005" = ~2005년, "구축" 조건의 핵심). */
  preserveRegistryTo?: string;
  /** 해당층(물건이 위치한 층, 총 층수와 다름) 하한 — 순수 층수(예: "1").
   * 탱크옥션 API는 100+층수 코드(flrBgn=101)를 쓰지만 여기는 사람이 읽는 값. */
  objectFloorMin?: string;
  /** 해당층 상한(순수 층수, 예: "3"). "저층 단타" 같은 조건의 핵심. */
  objectFloorMax?: string;
  excludeSpecialConditions: string[];
  pageSize: string;
  /** 사건번호 연도(탱크옥션 sn1, 예: "2024"). 빈 값이면 전체 연도. */
  caseYear?: string;
  /** 사건번호 일련번호(탱크옥션 sn2, 정확히 일치). 빈 값이면 무시. */
  caseSerial?: string;
  /** 물건번호(탱크옥션 pn). 빈 값이면 무시. */
  itemNumber?: string;
  /** 시/도 코드(탱크옥션 siCd, 예: 서울=11). 빈 값이면 전국. */
  regionSiCd?: string;
  /** 시/군/구 코드(탱크옥션 guCd). regionSiCd 선택 후에만 의미 있음. */
  regionGuCd?: string;
  /** 읍/면/동 코드(탱크옥션 dnCd). regionGuCd 선택 후에만 의미 있음. */
  regionDnCd?: string;
  /** 여러 지역을 동시 선택했을 때의 법정동 코드 목록(탱크옥션 adrPlural,
   * 콤마 구분 문자열, 예: "4128000000,4131000000"). 탱크옥션 즐겨찾기
   * 항목을 불러올 때만 채워지며, 관리자 화면에는 지역 코드 UI가 없어
   * 직접 편집할 수 없다 — 값이 있으면 검색 시 regionGuCd 단일값보다
   * 우선한다(실측: guCd 단일값만 쓰면 검색이 지나치게 좁아져 0건이
   * 나옴, 2026-07-17). */
  regionAdrPlural?: string;
  /** 세부주소/건물명 검색어(자유 텍스트, 탱크옥션 adrsEtc). */
  addressKeyword?: string;
  /** 세부주소 검색 유형(탱크옥션 adrsEtcType): "0" 선택(전체), "1" 건물명, "2" 지번. */
  addressKeywordType?: string;
  /** 최저가 하한(원 단위 문자열, 탱크옥션 minbAmtBgn). */
  minPriceMin?: string;
  /** 최저가 상한(원 단위 문자열, 탱크옥션 minbAmtEnd). */
  minPriceMax?: string;
  /** 최저가율 하한(0~1 소수 문자열, 탱크옥션 minbPctBgn, 예: "0.5" = 50%). */
  minPricePctMin?: string;
  /** 최저가율 상한(0~1 소수 문자열, 탱크옥션 minbPctEnd). */
  minPricePctMax?: string;
  /** 대지면적 하한(㎡, 탱크옥션 landSqmBgn). */
  landAreaMin?: string;
  /** 대지면적 상한(㎡, 탱크옥션 landSqmEnd). */
  landAreaMax?: string;
  /** 건물면적 하한(㎡, 탱크옥션 bldgSqmBgn). */
  buildingAreaMin?: string;
  /** 건물면적 상한(㎡, 탱크옥션 bldgSqmEnd). */
  buildingAreaMax?: string;
  /** 총 층수 하한(탱크옥션 totFlrBgn). */
  totalFloorMin?: string;
  /** 총 층수 상한(탱크옥션 totFlrEnd). */
  totalFloorMax?: string;
  /** 유찰 횟수 하한(탱크옥션 fbCntBgn). */
  failCountMin?: string;
  /** 유찰 횟수 상한(탱크옥션 fbCntEnd). */
  failCountMax?: string;
  /** 매각기일 시작일(YYYY-MM-DD, 탱크옥션 bgnDt). */
  bidDateFrom?: string;
  /** 매각기일 종료일(YYYY-MM-DD, 탱크옥션 endDt). */
  bidDateTo?: string;
  /** 경매구분(탱크옥션 auctType: 0=전체, 1=임의경매, 2=강제경매 — 검색 폼 select 실측). */
  auctionType?: string;
  /** 매각/공고 구분(탱크옥션 dpslDvsn 코드 — 검색 폼 select 실측, 0=전체). */
  saleDivision?: string;
};

/** 매일 예약 작업의 관심조건 목록에서 선택할 수 있는 특수 항목(가상
 * 프리셋). 탱크옥션 검색조건이 아니라, 입찰기일이 오늘인 기존 DB 물건을
 * 재조회해 낙찰 여부/변경사항을 갱신하는 별도 동작이다. */
export const TODAY_BID_DATE_PRESET_ID = "__TODAY_BID_DATE__";
export const TODAY_BID_DATE_PRESET_LABEL = "당일물건 조회(낙찰/변경 갱신)";

/** 관리자가 이름 붙여 저장한 검색조건("즐겨찾기") — 아파트/빌라 같은 고정
 * 프리셋 버튼처럼 목록에서 눌러 즉시 적용/조회할 수 있다. */
export type SavedSearchPreset = {
  id: string;
  name: string;
  search: CrawlerSearchConfig;
  createdAt: string;
  updatedAt: string;
};

export type CrawlerAlgorithmConfig = {
  enabled: boolean;
  minArea: number;
  minGapPriceMan: number;
  minHouseholds: number;
  registryKeyword: string;
  telegramEnabled: boolean;
};

export type CrawlerScheduleConfig = {
  enabled: boolean;
  time: string;
  /** @deprecated 단일 프리셋 하위호환용. 새 UI는 presets(배열)를 사용한다. */
  preset: string;
  /** 매일 예약 작업 때 순서대로 수집·조회할 관심조건(저장된 검색조건) 이름 목록.
   * 비어 있으면 preset(단일, 하위호환)을 사용한다. */
  presets?: string[];
  repeatAfterCollect: boolean;
  excludeDuplicates: boolean;
  repeatDaily: boolean;
  oneTimeCompleted?: boolean;
  /** 자동 스케줄 실행 시 사용할 크롤러 경로. 미지정 시 v1(기존 Selenium, 회귀 없음). */
  crawlerVersion?: CrawlerVersion;
  /** 매일 작업을 실행하지 않을 요일 목록. 0=일 1=월 2=화 3=수 4=목 5=금 6=토(KST 기준).
   * 비어 있으면(미지정 포함) 매일 실행된다(기존 동작 그대로 유지). */
  excludeWeekdays?: number[];
  /** 신규 물건이 나오면 텔레그램으로 물건 목록을 보낼 관심조건 이름(presets의 부분집합). */
  alertPresets?: string[];
};

export type CrawlerCredentialsConfig = {
  userId: string;
  password: string;
};

export type CrawlerConfig = {
  search: CrawlerSearchConfig;
  algorithm: CrawlerAlgorithmConfig;
  schedule: CrawlerScheduleConfig;
  credentials: CrawlerCredentialsConfig;
  naverCredentials: CrawlerCredentialsConfig;
  savedSearches: SavedSearchPreset[];
};

export const DEFAULT_CRAWLER_CONFIG: CrawlerConfig = {
  search: {
    listType: "auction",
    propertyTypes: [],
    status: "진행물건",
    appraisalMin: "",
    appraisalMax: "",
    preserveRegistryFrom: "",
    excludeSpecialConditions: [],
    pageSize: "100",
  },
  algorithm: {
    enabled: true,
    minArea: 85,
    minGapPriceMan: 50000,
    minHouseholds: 10000,
    registryKeyword: "",
    telegramEnabled: true,
  },
  schedule: {
    enabled: false,
    time: "00:00",
    preset: "현재",
    presets: [],
    repeatAfterCollect: false,
    excludeDuplicates: true,
    repeatDaily: true,
    oneTimeCompleted: false,
    excludeWeekdays: [],
  },
  credentials: {
    userId: process.env.TANKAUCTION_ID ?? process.env.TANK_AUCTION_USER ?? "",
    password: process.env.TANKAUCTION_PW ?? process.env.TANK_AUCTION_PASSWORD ?? "",
  },
  naverCredentials: {
    userId: "",
    password: "",
  },
  savedSearches: [],
};

export type CollectUrlsDto = {
  preset: string;
  clear?: boolean;
  search?: Partial<CrawlerSearchConfig>;
  crawlerVersion?: CrawlerVersion;
};

/**
 * v1: 기존 Selenium 전체 경로 (/crawl/start)
 * v2: HTTPX(목록/상세) + Selenium(네이버부동산) 하이브리드 (/crawl/start-v2)
 * v3: 완전 HTTPX(브라우저 없음, curl_cffi 기반 네이버 조회 포함) (/crawl/start-v3)
 * 미지정 시 v1(기존 동작, 회귀 없음).
 */
export type CrawlerVersion = "v1" | "v2" | "v3";

export type StartCrawlDto = {
  urls?: string[];
  repeatAfterCollect?: boolean;
  crawlerVersion?: CrawlerVersion;
  /** 주소추가 때 중복이라 재크롤링을 건너뛴 기존 DB 물건들에 대해서도
   * 매도분석(국토부 실거래가 매칭)을 돌릴지 여부. 사용자가 명시적으로
   * 체크박스를 켠 경우에만 true — 매번 자동으로 돌리면 진행물건
   * 조회 시에도 매도분석과 무관하게 수천 건이 매번 재매칭되는 낭비가
   * 발생함(사용자 지적, 2026-08-01). */
  runResaleAnalysisForExisting?: boolean;
};

export type CrawlerLoginDto = {
  userId?: string;
  password?: string;
};

/** 탱크옥션 "즐겨쓰는 검색" 항목(server_v3.py: _fetch_favorite_searches_v3). */
export type TankFavoriteSearch = {
  id: string;
  title: string;
  count?: number;
  search: Partial<CrawlerSearchConfig>;
};

export type SaveSearchPresetDto = {
  id?: string;
  name: string;
  search: CrawlerSearchConfig;
};

export type ManageUrlsDto = {
  action: "add" | "remove" | "clear" | "load";
  url?: string;
  indices?: number[];
  urls?: CrawlerUrlEntry[];
};

export type CrawlerUrlEntry = {
  label: string;
  url: string;
  /** 진행상태를 "매각"으로 검색했을 때 목록 응답에 이미 포함된 낙찰가/
   * 낙찰일(탱크 sucb_amt/bid_dt) — 상세 크롤링 전에도 작업목록에서 바로
   * 보여줄 수 있어 매도분석 대상을 가늠하기 쉬워진다(사용자 요청,
   * 2026-08-01). 진행중 물건 등 아직 낙찰 안 됐으면 비어있다. */
  salePrice?: number;
  saleDate?: string;
};

export type CrawlerPhase =
  | "idle"
  | "starting"
  | "logging_in"
  | "collecting"
  | "crawling"
  | "stopped"
  | "error";

export type CrawlerStatus = {
  workerRunning: boolean;
  browserReady: boolean;
  phase: CrawlerPhase;
  preset: string;
  urls: CrawlerUrlEntry[];
  completed: number;
  total: number;
  created: number;
  updated: number;
  /** 이번 조회에서 실패한 물건 수(v3 워커). completed에는 실패도 포함된다. */
  failed?: number;
  /** 내용이 부족해 저장하지 않은 물건 수(v3 워커). */
  skipped?: number;
  failReasons?: Record<string, number>;
  repeatAfterCollect: boolean;
  scheduledTime: string | null;
  scheduleEnabled: boolean;
  scheduleRepeatDaily: boolean;
  excludeDuplicates: boolean;
  error: string | null;
  lastMessage: string | null;
  tankLoggedIn?: boolean | null;
  remoteWorker?: boolean;
};

export type CrawlerLogEntry = {
  at: string;
  level: "info" | "warn" | "error";
  message: string;
  /** 매일 예약 작업(스케줄러)이 실행되는 동안 남겨진 로그인지. 개별 로그
   * 메시지마다 태그 문자열을 붙이는 방식은 collectUrls/startCrawl 안에서
   * 나오는 세부 로그(수집 건수, 중복 제외 등)를 빠짐없이 커버하기
   * 어려워, appendLog 호출 시점의 실행 컨텍스트를 그대로 기록한다. */
  scheduler?: boolean;
};
