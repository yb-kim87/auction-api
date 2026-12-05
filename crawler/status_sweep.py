"""취하·변경 점검 — 매각기일이 내일 이후인 "진행외/종국" 물건을 목록만 조회해 상태 코드를 돌려준다.

상세 조회는 하지 않는다. 대상 종류는 아파트·빌라(연립·다세대·도시형)·오피스텔(주거·상업)로,
2026-12-05 실측에서 하루 목록 요청 약 9번(종국 3 + 진행외 6)이면 DB의 해당 물건을 모두 잡았다.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

from http_client import fetch_list_page_with_preset, login, make_client
from presets_httpx import PROPERTY_TYPE_CODES, build_query_from_search_config

_PROPERTY_LABELS = ("아파트", "연립주택", "다세대주택", "도시형생활주택", "오피스텔(주거)", "오피스텔(상업)")
_STAT_CODES = ("14", "13")  # 종국물건(취하·기각·각하), 진행외물건(변경·미진행·정지 등)
_PAGE_SIZE = 100
_MAX_PAGES_PER_STAT = 15
_PAGE_DELAY_SEC = 3


async def run_status_sweep() -> dict:
    tomorrow = (datetime.now(timezone(timedelta(hours=9))) + timedelta(days=1)).strftime("%Y-%m-%d")
    items: list[dict] = []
    requests = 0
    truncated = False
    async with make_client() as client:
        await login(client)
        for stat in _STAT_CODES:
            path, params = build_query_from_search_config({"listType": "auction", "bidDateFrom": tomorrow})
            params["stat"] = stat
            params["chkCtgrsCd[]"] = [code for label in _PROPERTY_LABELS for code in PROPERTY_TYPE_CODES[label]]
            for page in range(1, _MAX_PAGES_PER_STAT + 1):
                if requests:
                    await asyncio.sleep(_PAGE_DELAY_SEC)
                data = await fetch_list_page_with_preset(client, path, params, page_no=page, data_size=_PAGE_SIZE)
                requests += 1
                rows = next(
                    (v for v in data.values() if isinstance(v, list) and v and isinstance(v[0], dict)), []
                )
                items.extend({"tid": r.get("tid"), "sta1": r.get("sta1"), "sta2": r.get("sta2")} for r in rows)
                if len(rows) < _PAGE_SIZE:
                    break
            else:
                truncated = True
    return {"items": items, "requests": requests, "truncated": truncated}
