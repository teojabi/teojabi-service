// @ts-nocheck
// 데이터 API (Supabase Edge Function) — beta-service/serve.mjs 의 스냅샷 기반 엔드포인트 이식.
//   GET .../data/api/runtime
//   GET .../data/api/health
//   GET .../data/api/catalog?<browse query>
//   GET .../data/api/neighborhoods
//   GET .../data/api/activity
//   GET .../data/api/recommendations?<browse query>
// 스냅샷은 Supabase `public.snapshots` 테이블에서 읽는다. (서버가 큐레이션 후 업로드)
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { isBlockedBot, rateLimitHeaders, takeRateLimit } from "../_shared/rate-limit.ts";
import { selectedCatalog } from "./lib/selected-catalog.mjs";
import { browseCatalog, suggestCatalogChanges, DOCUMENT_LINKS } from "./lib/catalog.mjs";
import { buildParcelContext, buildBuildingRecords, buildRiskReview } from "./lib/risk-policy.mjs";
import { normalizeLandRecord } from "./lib/land-policy.mjs";
import { normalizeSiteParcels } from "./lib/site-policy.mjs";
import { nearbyTransactions } from "./lib/market.mjs";
import { adaptDiscoRows } from "./lib/disco-adapter.mjs";
import { DISCO_CONTRACT } from "./lib/disco-contract.mjs";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const ALLOWED_ORIGINS = ["https://teojabi.com", "https://www.teojabi.com"];
const ALLOWED_REFERER_HOSTS = ["teojabi.com", "www.teojabi.com", "127.0.0.1", "localhost"];
// Premium inventory/plan/analysis data is served by the authenticated beta-service.
// Deny these routes here so the no-verify-jwt Edge Function can no longer be used to scrape them.
const PREMIUM_PREFIXES = [
  "/api/catalog",
  "/api/recommendations",
  "/api/site-parcels",
  "/api/parcel-context/",
  "/api/parcel-documents/",
  "/api/commercial",
  "/api/surrounding",
  "/api/risk/",
  "/api/site-context/",
  "/api/building-records/",
  "/api/land-record/",
  "/api/nearby-transactions/",
];
const isPremiumPath = (path: string) =>
  PREMIUM_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix));
const GUARD_ON = Deno.env.get("DATA_GUARD") !== "off";
const NAVER_MAP_CLIENT_ID = Deno.env.get("NAVER_MAP_CLIENT_ID") || "f8td9fq8kq";
const ACCOUNT_API_BASE = Deno.env.get("ACCOUNT_API_BASE") || "https://api.teojabi.com";

function corsHeaders(origin: string | null): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET,HEAD,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  };
}
function json(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders(origin) });
}
function allowedReferer(referer: string | null): boolean {
  try {
    const host = new URL(String(referer || "")).hostname;
    return Boolean(host) && ALLOWED_REFERER_HOSTS.includes(host);
  } catch {
    return false;
  }
}

let snapshotCache: Record<string, any> | null = null;
let snapshotCachedAt = 0;
async function loadSnapshots(): Promise<Record<string, any>> {
  if (snapshotCache && Date.now() - snapshotCachedAt < 60000) return snapshotCache;
  const { data, error } = await db.from("snapshots").select("name,data");
  if (error) throw error;
  const map: Record<string, any> = {};
  for (const row of data || []) map[row.name] = row.data;
  snapshotCache = map;
  snapshotCachedAt = Date.now();
  return map;
}

function catalog(snaps: Record<string, any>) {
  const hidden = new Set(Array.isArray(snaps["curation-hidden"]?.ids) ? snaps["curation-hidden"].ids : []);
  const snapshot = snaps["selected-catalog"];
  const filtered = snapshot && Array.isArray(snapshot.rows)
    ? { ...snapshot, rows: snapshot.rows.filter((row: any) => !hidden.has(row.id)) }
    : snapshot;
  return selectedCatalog(filtered, snaps["selected-zoning"], snaps["selected-development"]);
}

function neighborhoodIndex(snaps: Record<string, any>) {
  const snapshot = snaps["neighborhoods"];
  if (snapshot?.status === "ready" && snapshot.districts && Object.keys(snapshot.districts).length) {
    return snapshot.districts;
  }
  const hidden = new Set(Array.isArray(snaps["curation-hidden"]?.ids) ? snaps["curation-hidden"].ids : []);
  const fallback: Record<string, Set<string>> = {};
  for (const row of (snaps["selected-catalog"]?.rows || [])) {
    if (hidden.has(row.id) || !row.district || !row.neighborhood) continue;
    (fallback[row.district] ??= new Set()).add(row.neighborhood);
  }
  return Object.fromEntries(Object.entries(fallback).map(([district, set]) => [district, [...set].sort((a, b) => a.localeCompare(b, "ko-KR"))]));
}


function parseRef(address, pnu) {
  let normalized = String(address || "").replace(/\s+/g, " ").trim();
  normalized = normalized.replace(/^서울시 /, "서울특별시 ");
  normalized = normalized.replace(/번지$/, "").trim();
  const addresses = normalized ? [...new Set([normalized, normalized + "번지", String(address || "")].filter(Boolean))] : [];
  const parts = normalized.split(/\s+/).filter(Boolean);
  const district = parts.find((p) => p.endsWith("구") || p.endsWith("군")) || "";
  const neighborhood = parts.find((p) => ["동", "가", "읍", "면"].some((s) => p.endsWith(s))) || "";
  let lotPair = null, mainPair = null, subPair = null, patterns = null;
  if (/^11\d{17}$/.test(String(pnu || ""))) {
    const mainLot = String(Number(String(pnu).slice(11, 15)));
    const subLot = String(Number(String(pnu).slice(15, 19)));
    const lotText = subLot === "0" ? mainLot : mainLot + "-" + subLot;
    lotPair = [lotText, lotText + "번지"];
    mainPair = [mainLot, mainLot.padStart(4, "0")];
    subPair = [subLot, subLot.padStart(4, "0")];
    if (district && neighborhood) patterns = ["%" + district + "%" + neighborhood + "% " + lotText, "%" + district + "%" + neighborhood + "% " + lotText + "번지"];
  }
  return { address: normalized, addresses, district, neighborhood, lotPair, mainPair, subPair, patterns };
}

function buildNaverListing(raw) {
  if (!raw || raw.status !== "ready") return null;
  return { id: `naver:${raw.sourceId}`, source: "naver", sourceId: raw.sourceId, district: raw.district || "", neighborhood: raw.neighborhood || "",
    address: raw.address || "", pnu: raw.pnu || null, position: raw.position || null, priceWon: raw.priceWon || null,
    areaM2: raw.areaM2 || null, floorAreaM2: raw.floorAreaM2 || null, description: raw.description || "", floorInfo: raw.floorInfo || "",
    zoning: raw.zoning || { status: "missing", groups: [], entries: [] }, development: null, kind: raw.kind || "building", kindConfirmed: true,
    areaSource: "listing", floorAreaSource: "listing", locationStatus: "pin-estimated", nearbyTransactions: { status: "unavailable", cases: [] } };
}
function splitAuctionAddress(item) {
  const full = String(item.full_address || "").trim(), lot = String(item.lot_no || "").trim();
  let land = full, detail = String(item.building_list || "").trim();
  if (lot) { const idx = full.indexOf(lot); if (idx >= 0) { land = full.slice(0, idx + lot.length).trim(); const rest = full.slice(idx + lot.length).trim(); if (rest) detail = rest; } }
  if (!land) land = [item.sido, item.sigu, item.dong, lot].map((v) => String(v || "").trim()).filter(Boolean).join(" ");
  return { land, detail };
}
function buildAuctionListing(item) {
  if (!item || !item.docid) return null;
  const split = splitAuctionAddress(item);
  return { id: `auction:${item.docid}`, source: "auction", sourceId: String(item.docid), sourceUrl: "",
    district: item.sigu || "", neighborhood: item.dong || "", address: split.land || item.full_address || "", detailAddress: split.detail,
    pnu: /^11\d{17}$/.test(String(item.pnu || "")) ? item.pnu : null,
    position: Number.isFinite(item.lat) && Number.isFinite(item.lng) ? { lat: Number(item.lat), lng: Number(item.lng) } : null,
    priceWon: item.min_price == null ? null : Number(item.min_price), areaM2: item.area_max == null ? null : Number(item.area_max), floorAreaM2: null,
    description: "", floorInfo: "", kind: "building", kindConfirmed: true, areaSource: "listing", floorAreaSource: "listing", locationStatus: "pin-estimated",
    zoning: { status: "missing", groups: [], entries: [] }, development: null, nearbyTransactions: { status: "unavailable", cases: [] }, origin: "auction" };
}
function buildOnbidListing(item) {
  if (!item || !item.cltr_mng_no) return null;
  const id = item.pbct_cdtn_no ? `onbid:${item.cltr_mng_no}::${item.pbct_cdtn_no}` : `onbid:${item.cltr_mng_no}`;
  const lat = item.lat == null ? NaN : Number(item.lat), lng = item.lng == null ? NaN : Number(item.lng);
  return { id, source: "onbid", sourceId: String(item.cltr_mng_no), sourceUrl: "",
    district: item.sigu || "", neighborhood: item.dong || "", address: item.full_address || "",
    pnu: /^11\d{17}$/.test(String(item.pnu || "")) ? item.pnu : null,
    position: Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null,
    priceWon: item.lowst_bid_prc == null ? null : Number(item.lowst_bid_prc),
    areaM2: item.land_area_m2 == null ? null : Number(item.land_area_m2),
    floorAreaM2: item.building_area_m2 == null ? null : Number(item.building_area_m2),
    description: "", floorInfo: "", kind: "building", kindConfirmed: true, areaSource: "listing", floorAreaSource: "listing", locationStatus: "pin-estimated",
    zoning: { status: "missing", groups: [], entries: [] }, development: null, nearbyTransactions: { status: "unavailable", cases: [] }, origin: "onbid" };
}
async function findListingEdge(database, data, id) {
  const key = String(id || "");
  if (key.startsWith("auction:")) { const { data: raw } = await database.rpc("teojabi_auction_item", { p_docid: key.slice(8) }); return buildAuctionListing(raw); }
  if (key.startsWith("onbid:")) {
    const [cltr, pbct] = key.slice(6).split("::");
    if (!cltr) return null;
    let query = database.from("onbid_item").select("*").eq("cltr_mng_no", cltr);
    if (pbct) query = query.eq("pbct_cdtn_no", pbct);
    const { data: raw, error } = await query.limit(1).maybeSingle();
    if (error) throw error;
    const listing = buildOnbidListing(raw);
    if (listing && !listing.pnu && listing.position) {
      try {
        const { data: near } = await database.rpc("teojabi_nearest_parcel", { p_lat: listing.position.lat, p_lng: listing.position.lng });
        if (near && near.status === "ready" && near.pnu && near.distanceM <= 150) listing.pnu = near.pnu;
      } catch (_e) { /* 좌표 기반 필지 조회 실패 */ }
    }
    return listing;
  }
  const inCatalog = data.rows.find((row) => row.id === key);
  if (inCatalog) return inCatalog;
  const { data: raw } = await database.rpc("teojabi_naver_listing", { p_num: key.split(":").slice(1).join(":") });
  return buildNaverListing(raw);
}
async function attachParcelDistrict(database, raw) {
  if (!raw) return;
  if (!/^11\d{17}$/.test(String(raw.pnu || ""))) { raw.districtParcel = null; return; }
  try {
    const { data } = await database.rpc("teojabi_parcel_district", { p_pnu: raw.pnu });
    raw.districtParcel = data || null;
  } catch (_e) { raw.districtParcel = null; }
}
async function attachDistrictPlan(database, raw) {
  await attachParcelDistrict(database, raw);
  const planRows = (raw.plans && raw.plans.rows) || [];
  const names = [];
  for (const row of planRows) { for (const key of ["dgmName", "name"]) { const v = row[key]; if (typeof v === "string" && v.trim()) { names.push(v.trim()); break; } } }
  const farNames = [...new Set(names)].sort().slice(0, 20);
  if (farNames.length) {
    const { data: sources } = await database.rpc("teojabi_district_sources", { p_names: farNames });
    const byName = new Map();
    for (const item of ((sources && sources.rows) || [])) if (!byName.has(item.dgmName)) byName.set(item.dgmName, item);
    const mergeKeys = ["baseNoticeNo","baseNoticeDate","baseNoticeName","baseNoticeUrl","originNoticeNo","originNoticeDate","latestNoticeNo","latestNoticeDate","repKind","repGroup","repName","repUrl","repDate","repUsed","guidelines"];
    for (const row of planRows) { const item = byName.get(row.dgmName); if (!item) continue; for (const k of mergeKeys) row[k] = item[k]; }
    const { data: far } = await database.rpc("teojabi_far", { p_names: farNames });
    raw.far = far;
  } else {
    raw.far = { status: "mismatch", rows: [] };
  }
  return raw;
}

// ===== Phase 1 agent API (free read-only) =====
// 공개 에이전트용 경로는 기존 웹 보호(Origin/Referer/봇 가드)와 분리한다.
// 프론트엔드 UI는 이 경로를 사용하지 않는다.
const AGENT_DISCLAIMER =
  "공시·원문 기반 사실 요약이며, 실제 거래·입찰 전 공식 등기/현장 확인이 필요합니다.";
const AGENT_FRESH_MS = 72 * 60 * 60 * 1000;

function agentCorsHeaders(cacheable = false): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Protocol-Version, X-Requested-With",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": cacheable ? "public, max-age=60" : "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  };
}
function agentJson(body: unknown, status = 200, cacheable = false, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...agentCorsHeaders(cacheable), ...extraHeaders },
  });
}
function agentText(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { ...agentCorsHeaders(true), "Content-Type": "text/plain; charset=utf-8" },
  });
}
function agentNum(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function agentInt(value: unknown, fallback: number | null = null): number | null {
  const n = agentNum(value);
  return n == null ? fallback : Math.trunc(n);
}
function agentFreshness(updatedAt: unknown): string {
  if (updatedAt == null || updatedAt === "") return "unknown";
  let text = String(updatedAt).trim().replace(" ", "T");
  // disco_raw.crawled_at / commercial_districts.updated_at은 KST 기준 timestamp without time zone이다.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(text)) text += "+09:00";
  const t = Date.parse(text);
  if (!Number.isFinite(t)) return "unknown";
  const diff = Date.now() - t;
  if (diff < -60 * 60 * 1000) return "unknown";
  return diff <= AGENT_FRESH_MS ? "fresh" : "stale";
}
function formatWon(value: unknown): string | null {
  const n = agentNum(value);
  if (n == null || n <= 0) return null;
  const won = Math.round(n);
  const comma = (v: number) => v.toLocaleString("ko-KR");
  if (won >= 100000000) {
    const eok = Math.floor(won / 100000000);
    const rest = won % 100000000;
    if (rest === 0) return `${eok}억원`;
    if (rest < 10000) return `${eok}억 ${comma(rest)}원`;
    return `${eok}억 ${comma(Math.floor(rest / 10000))}만원`;
  }
  if (won >= 10000) return `${comma(Math.floor(won / 10000))}만원`;
  return `${comma(won)}원`;
}
function agentContract(payload: Record<string, unknown>, source: string, updatedAt: unknown) {
  return {
    ...payload,
    source,
    retrieved_at: updatedAt ?? null,
    updated_at: updatedAt ?? null,
    freshness_status: agentFreshness(updatedAt),
    verification_required: true,
    disclaimer: AGENT_DISCLAIMER,
  };
}
function appendParam(params: URLSearchParams, key: string, value: unknown) {
  if (value == null) return;
  const values = Array.isArray(value) ? value : [value];
  for (const item of values) {
    if (item == null) continue;
    const text = String(item).trim();
    if (text) params.append(key, text);
  }
}
const AGENT_SIGNUP_URL = "https://teojabi.com/agent.html";
const envPositiveInt = (name: string, fallback: number) => {
  const value = Number.parseInt(Deno.env.get(name) ?? "", 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
const AGENT_KEY_MINUTE_LIMIT = envPositiveInt("AGENT_KEY_MINUTE_LIMIT", 60);
const AGENT_KEY_DAILY_LIMIT = envPositiveInt("AGENT_KEY_DAILY_LIMIT", 1000);
const AGENT_KEY_MINUTE_WINDOW_MS = 60_000;
const agentKeyMinuteBuckets = new Map<string, { count: number; resetAt: number }>();
function agentKeyMinuteOk(keyId: string): boolean {
  const now = Date.now();
  if (agentKeyMinuteBuckets.size >= 5000) {
    for (const [key, bucket] of agentKeyMinuteBuckets) {
      if (bucket.resetAt <= now) agentKeyMinuteBuckets.delete(key);
    }
    if (agentKeyMinuteBuckets.size >= 5000) {
      const oldest = agentKeyMinuteBuckets.keys().next().value;
      if (oldest) agentKeyMinuteBuckets.delete(oldest);
    }
  }
  let bucket = agentKeyMinuteBuckets.get(keyId);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + AGENT_KEY_MINUTE_WINDOW_MS };
  }
  bucket.count += 1;
  agentKeyMinuteBuckets.set(keyId, bucket);
  return bucket.count <= AGENT_KEY_MINUTE_LIMIT;
}
async function agentKeyHash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
function agentBearer(request: Request): string {
  const auth = String(request.headers.get("authorization") || "");
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (match) return match[1].trim();
  return String(request.headers.get("x-api-key") || "").trim();
}
async function agentRequireAuth(request: Request): Promise<
  { ok: true; keyId: string; userId: string; callsToday: number | null } |
  { ok: false; status: number; body: Record<string, unknown> }
> {
  const token = agentBearer(request);
  if (!token || !token.startsWith("tj_live_")) {
    return {
      ok: false,
      status: 401,
      body: {
        status: "auth-required",
        message: "가입 후 무료 API 키를 발급받아 Authorization: Bearer <키>로 호출하세요.",
        signup_url: AGENT_SIGNUP_URL,
      },
    };
  }
  const { data, error } = await db.rpc("teojabi_agent_api_key_verify", {
    p_key_hash: await agentKeyHash(token),
  });
  if (error) throw error;
  if (!data || data.status !== "ok") {
    return {
      ok: false,
      status: 401,
      body: {
        status: "auth-required",
        message: "유효하지 않거나 해지된 API 키입니다. 안내 페이지에서 새 키를 발급받으세요.",
        signup_url: AGENT_SIGNUP_URL,
      },
    };
  }
  const keyId = String(data.key_id);
  const callsToday = data.calls_today == null ? null : Number(data.calls_today);
  if (callsToday != null && callsToday > AGENT_KEY_DAILY_LIMIT) {
    return {
      ok: false,
      status: 429,
      body: {
        status: "rate-limited",
        message: `API 키 일일 호출 한도(${AGENT_KEY_DAILY_LIMIT}회)를 초과했습니다. 내일(한국시간) 다시 시도해 주세요.`,
      },
    };
  }
  if (!agentKeyMinuteOk(keyId)) {
    return {
      ok: false,
      status: 429,
      body: {
        status: "rate-limited",
        message: `API 키 분당 호출 한도(${AGENT_KEY_MINUTE_LIMIT}회)를 초과했습니다. 잠시 후 다시 시도해 주세요.`,
      },
    };
  }
  return {
    ok: true,
    keyId,
    userId: String(data.user_id),
    callsToday,
  };
}
function agentQueryArgs(params: URLSearchParams): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    if (["districts", "zones", "usages"].includes(key)) {
      args[key] = values.flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
    } else {
      args[key] = values[values.length - 1];
    }
  }
  return args;
}
function agentEdgeUrl(fn: string, path: string, params?: URLSearchParams): URL {
  const base = (Deno.env.get("SUPABASE_URL") || "").replace(/\/$/, "");
  if (!base) throw new Error("SUPABASE_URL is not configured");
  const url = new URL(`${base}/functions/v1/${fn}${path}`);
  if (params) {
    for (const [key, value] of params.entries()) url.searchParams.append(key, value);
  }
  return url;
}
async function callEdge(fn: string, path: string, params?: URLSearchParams): Promise<any> {
  const response = await fetch(agentEdgeUrl(fn, path, params), {
    headers: {
      Origin: "https://teojabi.com",
      Referer: "https://teojabi.com/",
      "User-Agent": "teojabi-agent/1.0",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(body?.message || `edge ${fn} ${response.status}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return body;
}
async function latestCrawledAt(table: "auction_item" | "onbid_item" | "disco_raw"): Promise<string | null> {
  const { data } = await db.from(table).select("crawled_at")
    .order("crawled_at", { ascending: false }).limit(1);
  return data?.[0]?.crawled_at ?? null;
}
function pnuValue(value: unknown): string | null {
  return typeof value === "string" && /^[0-9]{19}$/.test(value) ? value : null;
}
function pickAuctionRow(row: any) {
  return {
    id: `auction:${row.docid}`,
    source: "court_auction",
    source_id: String(row.docid),
    court_name: row.court_name ?? null,
    case_no: row.case_no ?? null,
    usage_name: row.usage_name ?? null,
    appraised_amount_won: agentNum(row.appraised_amt),
    appraised_amount_display: formatWon(row.appraised_amt),
    minimum_price_won: agentNum(row.min_price),
    minimum_price_display: formatWon(row.min_price),
    notified_minimum_price_won: agentNum(row.noti_min_price),
    notified_min_price_rate: agentNum(row.noti_min_rate),
    fail_count: agentNum(row.fail_count),
    sale_date: row.sale_date ?? null,
    sale_hour: row.sale_hour ?? null,
    address: row.full_address ?? null,
    pnu: pnuValue(row.pnu),
    district: row.sigu ?? null,
    neighborhood: row.dong ?? null,
    area_m2: agentNum(row.area_max),
    land_area_m2: agentNum(row.land_area_m2),
    building_area_m2: agentNum(row.building_area_m2),
    use_zone: row.use_zone ?? null,
    road_width_m: agentNum(row.road_width_m),
    deal_type: row.deal_type_final ?? row.deal_type ?? null,
    verification_required: true,
  };
}
function pickOnbidRow(row: any) {
  const id = row.pbct_cdtn_no
    ? `onbid:${row.cltr_mng_no}::${row.pbct_cdtn_no}`
    : `onbid:${row.cltr_mng_no}`;
  return {
    id,
    source: "onbid",
    source_id: String(row.cltr_mng_no),
    pbct_cdtn_no: row.pbct_cdtn_no ?? null,
    title: row.cltr_nm ?? null,
    usage_name: row.usg_mcls_nm || row.usg_lcls_nm || row.usg_scls_nm || null,
    appraised_amount_won: agentNum(row.appraised_amt),
    appraised_amount_display: formatWon(row.appraised_amt),
    minimum_bid_price_won: agentNum(row.lowst_bid_prc),
    minimum_bid_price_display: formatWon(row.lowst_bid_prc),
    minimum_bid_rate: agentNum(row.apsl_ctrs_lowst_ratio),
    bid_begin_at: row.bid_begin_dt ?? null,
    bid_end_at: row.bid_end_dt ?? null,
    address: row.full_address ?? null,
    pnu: pnuValue(row.pnu),
    district: row.sigu ?? null,
    neighborhood: row.dong ?? null,
    area_m2: agentNum(row.land_area_m2 ?? row.building_area_m2),
    land_area_m2: agentNum(row.land_area_m2),
    building_area_m2: agentNum(row.building_area_m2),
    use_zone: row.use_zone ?? null,
    road_width_m: agentNum(row.road_width_m),
    deal_type: row.deal_type ?? null,
    verification_required: true,
  };
}
async function agentSearchListings(args: Record<string, unknown> = {}) {
  const size = Math.max(1, Math.min(50, agentInt(args.size ?? args.limit, 20) ?? 20));
  const page = Math.max(1, agentInt(args.page, 1) ?? 1);
  const { data, error } = await db.rpc("teojabi_agent_search_listings", {
    p_districts: Array.isArray(args.districts) ? args.districts : null,
    p_dong: args.dong ?? null,
    p_q: args.q ?? null,
    p_budget_won: agentInt(args.budget_won, null),
    p_kind: args.kind ?? null,
    p_min_area_m2: agentNum(args.min_area_m2),
    p_max_area_m2: agentNum(args.max_area_m2),
    p_zones: Array.isArray(args.zones) ? args.zones : null,
    p_min_road_width_m: agentNum(args.min_road_width_m),
    p_sort: args.sort ?? "price",
    p_page: page,
    p_size: size,
    p_exclude_education: args.exclude_education === true,
    p_exclude_heritage: args.exclude_heritage === true,
    p_only_tourism: args.only_tourism === true,
    p_only_tourist_special: args.only_tourist_special === true,
  });
  if (error) throw error;
  return data;
}
async function agentSearchRentals(args: Record<string, unknown> = {}) {
  const size = Math.max(1, Math.min(50, agentInt(args.size ?? args.limit, 20) ?? 20));
  const page = Math.max(1, agentInt(args.page, 1) ?? 1);
  const { data, error } = await db.rpc("teojabi_agent_search_rentals", {
    p_districts: Array.isArray(args.districts) ? args.districts : null,
    p_dong: args.dong ?? null,
    p_q: args.q ?? null,
    p_deal_type: args.deal_type ?? null,
    p_min_deposit_won: agentInt(args.min_deposit_won, null),
    p_max_deposit_won: agentInt(args.max_deposit_won, null),
    p_min_monthly_rent_won: agentInt(args.min_monthly_rent_won, null),
    p_max_monthly_rent_won: agentInt(args.max_monthly_rent_won, null),
    p_min_area_m2: agentNum(args.min_area_m2),
    p_max_area_m2: agentNum(args.max_area_m2),
    p_sort: args.sort ?? "deposit",
    p_page: page,
    p_size: size,
  });
  if (error) throw error;
  return data;
}
async function agentListAuctions(args: Record<string, unknown> = {}) {
  const params = new URLSearchParams();
  appendParam(params, "gu", args.districts);
  appendParam(params, "usage", args.usages);
  appendParam(params, "zone", args.zones);
  for (const [target, value] of [
    ["kind", args.kind],
    ["dealType", args.deal_type],
    ["saleKind", args.sale_kind],
    ["minPrice", args.min_price_won],
    ["maxPrice", args.max_price_won],
    ["maxBidRate", args.max_bid_rate],
    ["minFail", args.min_fail_count],
    ["maxFail", args.max_fail_count],
    ["minArea", args.min_area_m2],
    ["maxArea", args.max_area_m2],
    ["saleFrom", args.sale_from],
    ["saleTo", args.sale_to],
    ["sort", args.sort ?? "sale"],
    ["q", args.q],
  ] as Array<[string, unknown]>) {
    if (value != null && String(value).trim() !== "") params.set(target, String(value).trim());
  }
  params.set("page", String(Math.max(1, agentInt(args.page, 1) ?? 1)));
  params.set("size", String(Math.max(1, Math.min(50, agentInt(args.size, 20) ?? 20))));
  const raw = await callEdge("auction", "/api/auctions", params);
  const updatedAt = await latestCrawledAt("auction_item");
  const freshness = agentFreshness(updatedAt);
  const rows = Array.isArray(raw?.rows)
    ? raw.rows.map((row: any) => ({
        ...pickAuctionRow(row),
        retrieved_at: updatedAt,
        updated_at: updatedAt,
        freshness_status: freshness,
      }))
    : [];
  return agentContract(
    { status: raw?.status ?? "ready", total: raw?.total ?? rows.length, page: raw?.page ?? 1, size: raw?.size ?? 20, rows },
    "court_auction",
    updatedAt,
  );
}
async function agentGetAuction(docid: string) {
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(docid)) return agentContract({ status: "invalid", reason: "INVALID_DOCID" }, "court_auction", null);
  const raw = await callEdge("auction", `/api/auctions/${encodeURIComponent(docid)}`);
  if (raw?.status !== "ready" || !raw.item) return agentContract({ status: raw?.status ?? "missing" }, "court_auction", null);
  const item = raw.item;
  const itemFull = item && typeof item === "object"
    ? Object.fromEntries(Object.entries(item).filter(([key]) => key !== "raw"))
    : null;
  const detail = raw.detail && typeof raw.detail === "object"
    ? Object.fromEntries(Object.entries(raw.detail).filter(([key]) => !["raw", "raw_file"].includes(key)))
    : null;
  const updatedAt = item.crawled_at ?? null;
  return agentContract(
    {
      status: "ready",
      item: { ...pickAuctionRow(item), retrieved_at: updatedAt, updated_at: updatedAt, freshness_status: agentFreshness(updatedAt) },
      item_full: itemFull,
      detail,
    },
    "court_auction",
    updatedAt,
  );
}
async function agentListOnbid(args: Record<string, unknown> = {}) {
  const params = new URLSearchParams();
  appendParam(params, "gu", args.districts);
  appendParam(params, "usage", args.usages);
  appendParam(params, "zone", args.zones);
  for (const [target, value] of [
    ["q", args.q],
    ["prptDivCd", args.property_division_code],
    ["dealType", args.deal_type],
    ["minPrice", args.min_price_won],
    ["maxPrice", args.max_price_won],
    ["minArea", args.min_area_m2],
    ["maxArea", args.max_area_m2],
    ["sort", args.sort ?? "bid"],
  ] as Array<[string, unknown]>) {
    if (value != null && String(value).trim() !== "") params.set(target, String(value).trim());
  }
  params.set("page", String(Math.max(1, agentInt(args.page, 1) ?? 1)));
  params.set("size", String(Math.max(1, Math.min(50, agentInt(args.size, 20) ?? 20))));
  const raw = await callEdge("onbid", "/api/onbid", params);
  const updatedAt = await latestCrawledAt("onbid_item");
  const freshness = agentFreshness(updatedAt);
  const rows = Array.isArray(raw?.rows)
    ? raw.rows.map((row: any) => ({
        ...pickOnbidRow(row),
        retrieved_at: updatedAt,
        updated_at: updatedAt,
        freshness_status: freshness,
      }))
    : [];
  return agentContract(
    { status: raw?.status ?? "ready", total: raw?.total ?? rows.length, page: raw?.page ?? 1, size: raw?.size ?? 20, rows },
    "onbid",
    updatedAt,
  );
}
async function agentGetOnbid(key: string) {
  if (!/^[A-Za-z0-9-]{4,30}(?:::[A-Za-z0-9-]{1,30})?$/.test(key)) {
    return agentContract({ status: "invalid", reason: "INVALID_ONBID_KEY" }, "onbid", null);
  }
  const raw = await callEdge("onbid", `/api/onbid/${encodeURIComponent(key)}`);
  if (raw?.status !== "ready" || !raw.item) return agentContract({ status: raw?.status ?? "missing" }, "onbid", null);
  const item = raw.item;
  const itemFull = item && typeof item === "object"
    ? Object.fromEntries(Object.entries(item).filter(([key]) => key !== "raw"))
    : null;
  const detail = raw.detail && typeof raw.detail === "object"
    ? Object.fromEntries(Object.entries(raw.detail).filter(([key]) => key !== "raw"))
    : null;
  const updatedAt = item.crawled_at ?? null;
  return agentContract(
    {
      status: "ready",
      item: { ...pickOnbidRow(item), retrieved_at: updatedAt, updated_at: updatedAt, freshness_status: agentFreshness(updatedAt) },
      item_full: itemFull,
      detail,
      results: Array.isArray(raw.results) ? raw.results : [],
    },
    "onbid",
    updatedAt,
  );
}
async function latestUpdatedAt(table: "commercial_districts"): Promise<string | null> {
  const { data } = await db.from(table).select("updated_at")
    .order("updated_at", { ascending: false }).limit(1);
  return data?.[0]?.updated_at ?? null;
}
async function agentNearbyTransactions(args: Record<string, unknown> = {}) {
  const id = String(args.id ?? "").trim();
  const lat = agentNum(args.lat);
  const lng = agentNum(args.lng);
  const snaps = await loadSnapshots();
  const data = catalog(snaps);
  let listing: any = null;
  if (id) {
    if (!/^(?:(?:listing|naver|naver-land):\d{1,30}|premium:[a-f0-9-]{36}|auction:[A-Za-z0-9]{4,40}|onbid:[A-Za-z0-9:._-]{4,80})$/.test(id)) {
      return agentContract({ status: "invalid", reason: "INVALID_LISTING_ID" }, "market_reference", null);
    }
    listing = await findListingEdge(db, data, id);
  } else if (lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng)) {
    let pnu = pnuValue(args.pnu);
    if (!pnu) {
      try {
        const { data: near } = await db.rpc("teojabi_nearest_parcel", { p_lat: lat, p_lng: lng });
        if (near?.status === "ready" && near.pnu && near.distanceM <= 150) pnu = near.pnu;
      } catch (_e) { /* 위치 기반 필지 조회 실패 */ }
    }
    listing = {
      id, source: id.split(":")[0] || "position", sourceId: id.split(":").slice(1).join(":") || `${lat},${lng}`,
      district: "", neighborhood: "", address: "", pnu, position: { lat, lng },
      priceWon: null, areaM2: null, floorAreaM2: null, kind: args.kind === "land" ? "land" : "building",
      origin: id.split(":")[0] || "position",
    };
  }
  if (!listing || !listing.position) {
    return agentContract({ status: "missing", cases: [] }, "market_reference", null);
  }
  const { data: txRaw, error } = await db.rpc("teojabi_nearby_transactions", { p_query: listing.position });
  if (error) throw error;
  if (!txRaw || txRaw.status !== "ready") throw new Error("Nearby data unavailable");
  const adapted = adaptDiscoRows(txRaw.rows, listing, listing.position, DISCO_CONTRACT);
  const result = nearbyTransactions(listing, adapted.records, adapted.context, { matchKind: false, onePerParcel: true });
  const updatedAt = await latestCrawledAt("disco_raw");
  const cases = Array.isArray(result.cases) ? result.cases.map((item: any) => ({
    id: item.id == null ? null : `transaction:${String(item.id).replace(/^disco_raw:/, "")}`,
    source: "market_reference",
    pnu: item.pnu,
    deal_date: item.dealDate,
    date_precision: item.datePrecision,
    kind: item.kind,
    price_won: item.priceWon,
    price_display: formatWon(item.priceWon),
    distance_m: item.distanceMeters == null ? null : Math.round(item.distanceMeters),
    area_m2: item.areaM2,
    floor_area_m2: item.floorAreaM2 ?? null,
    address: item.address ?? null,
    cancellation_status: item.cancellationStatus,
    ownership_transfer_confirmed: item.ownershipTransferConfirmed === true,
    source_reliability_high: item.sourceReliabilityHigh === true,
    retrieved_at: updatedAt,
    updated_at: updatedAt,
    freshness_status: agentFreshness(updatedAt),
    verification_required: true,
  })) : [];
  return agentContract(
    {
      status: result.status ?? "ready",
      listing_id: listing.id || id || null,
      pnu: listing.pnu ?? null,
      radius_m: result.radiusMeters ?? 500,
      expanded: result.expanded === true,
      window_months: result.windowMonths ?? 36,
      cases,
    },
    "market_reference",
    updatedAt,
  );
}
async function agentCommercial(args: Record<string, unknown> = {}) {
  const gu = String(args.district ?? args.gu ?? "").trim();
  const lat = agentNum(args.lat);
  const lng = agentNum(args.lng);
  const radius = Math.max(100, Math.min(3000, agentInt(args.radius, 500) ?? 500));
  if (!gu && (lat == null || lng == null)) {
    return agentContract({ status: "invalid", reason: "DISTRICT_OR_COORDS_REQUIRED" }, "commercial_estimate", null);
  }
  const query = gu ? { gu } : { lat, lng, radius };
  const { data: com, error } = await db.rpc("teojabi_commercial", { p_query: query });
  if (error) throw error;
  const updatedAt = await latestUpdatedAt("commercial_districts");
  return agentContract(
    {
      ...(com && typeof com === "object" ? com : { status: "missing" }),
      data_kind: "commercial_area_estimate",
      source_detail: "commercial_districts, commercial_sales, commercial_population",
    },
    "commercial_estimate",
    updatedAt,
  );
}
async function agentParcelBasic(pnu: string) {
  if (!/^11[0-9]{17}$/.test(pnu)) {
    return agentContract({ status: "invalid", reason: "INVALID_PNU" }, "teojabi_public_records", null);
  }
  const { data: raw, error } = await db.rpc("teojabi_parcel_context", { p_pnu: pnu });
  if (error) throw error;
  if (!raw) return agentContract({ status: "missing" }, "teojabi_public_records", null);
  raw.recap = { status: "skipped", rows: [] };
  raw.buildings = { status: "skipped", rows: [] };
  await attachParcelDistrict(db, raw);
  const result = buildParcelContext(pnu, raw) as any;
  if (result?.status === "error") return agentContract({ status: "error" }, "teojabi_public_records", null);
  const zones = Array.isArray(result.zones)
    ? result.zones.map((zone: any) => ({
        id: zone.id ?? null,
        title: zone.title ?? null,
        state: zone.state ?? null,
        value: zone.value ?? null,
        detail: zone.detail ?? null,
        applicability_confirmed: false,
      }))
    : [];
  return agentContract(
    {
      status: result.status ?? "ready",
      pnu,
      address: result.address ?? raw.address ?? null,
      baseline: result.baseline ?? null,
      road: result.road ?? null,
      zones,
      district_plan: result.districtParcel ? {
        status: result.districtParcel.status ?? null,
        plans: result.districtParcel.plans ?? [],
        has_district_value: result.districtParcel.hasDistrictValue === true,
      } : null,
      feasibility: "not-determined",
    },
    "teojabi_public_records",
    raw.observedAt ?? null,
  );
}
async function agentParcelDetails(pnu: string) {
  if (!/^11[0-9]{17}$/.test(pnu)) {
    return agentContract({ status: "invalid", reason: "INVALID_PNU" }, "teojabi_public_records", null);
  }
  const { data: raw, error } = await db.rpc("teojabi_parcel_context", { p_pnu: pnu });
  if (error) throw error;
  if (!raw) return agentContract({ status: "missing" }, "teojabi_public_records", null);
  raw.recap = { status: "skipped", rows: [] };
  raw.buildings = { status: "skipped", rows: [] };
  await attachParcelDistrict(db, raw);
  const context = buildParcelContext(pnu, raw) as any;
  if (context?.status === "error") {
    return agentContract({ status: "error" }, "teojabi_public_records", null);
  }

  const { data: addressData } = await db.rpc("teojabi_address", { p_pnu: pnu });
  let address = String(addressData ?? "").replace(/\s+/g, " ").trim();
  address = address.replace(/^서울시 /, "서울특별시 ").replace(/번지$/, "").trim();
  const ref = parseRef(address, pnu);
  const { data: registers, error: regError } = await db.rpc("teojabi_registers", {
    p_source_id: pnu,
    p_pnu: pnu,
    p_address: address,
    p_district: ref.district || null,
    p_neighborhood: ref.neighborhood || null,
    p_addresses: ref.addresses,
    p_lot_pair: ref.lotPair,
    p_main_pair: ref.mainPair,
    p_sub_pair: ref.subPair,
    p_patterns: ref.patterns,
  });
  if (regError) throw regError;
  const { data: landRaw, error: landError } = await db.rpc("teojabi_land_record", {
    p_source_id: pnu,
    p_pnu: pnu,
    p_address: address,
  });
  if (landError) throw landError;
  const listing = { id: pnu, sourceId: pnu, pnu, address: registers?.address ?? address };
  return agentContract(
    {
      status: context.status ?? "ready",
      pnu,
      address: listing.address,
      baseline: context.baseline ?? null,
      road: context.road ?? null,
      zones: context.zones ?? [],
      district_plan: context.districtParcel ?? null,
      building: buildBuildingRecords(listing, registers),
      land: normalizeLandRecord({ ...listing, areaM2: null }, landRaw ?? {}),
      registry: { status: "external", url: DOCUMENT_LINKS.registry },
      feasibility: "not-determined",
    },
    "teojabi_public_records",
    raw.observedAt ?? null,
  );
}
const AGENT_TOOLS = [
  {
    name: "search_listings",
    description: "서울·경기도 상업용 매물을 조건으로 검색한다. 가입 후 무료. 주소·원 단위 가격 포함(서울 매물은 PNU·플래그 포함). 외부 수집 매물 데이터이며 freshness_status와 source를 함께 반환한다.",
    inputSchema: {
      type: "object",
      properties: {
        districts: { type: "array", items: { type: "string" }, description: "서울 자치구·경기도 시군구(예: 강남구, 수원시 팔달구)" },
        dong: { type: "string", description: "법정동 이름" },
        q: { type: "string", description: "주소·동·용도·매물번호·PNU 검색어" },
        budget_won: { type: "integer", description: "매매가 상한(원)" },
        kind: { type: "string", enum: ["land", "building"] },
        min_area_m2: { type: "number", description: "최소 대지면적(㎡)" },
        max_area_m2: { type: "number", description: "최대 대지면적(㎡)" },
        zones: { type: "array", items: { type: "string" }, description: "용도지역(예: 상업지역, 일반상업지역)" },
        min_road_width_m: { type: "number", description: "최소 도로폭(m)" },
        exclude_education: { type: "boolean", description: "교육보호구역 해당 매물 제외" },
        exclude_heritage: { type: "boolean", description: "문화재보존구역 해당 매물 제외" },
        only_tourism: { type: "boolean", description: "관광숙박특화구역 해당 매물만 조회" },
        only_tourist_special: { type: "boolean", description: "법정 관광특구 해당 매물만 조회" },
        sort: { type: "string", enum: ["price", "area", "recent"], default: "price", description: "정렬 기준" },
        page: { type: "integer", minimum: 1, default: 1, description: "페이지 번호" },
        size: { type: "integer", minimum: 1, maximum: 50, default: 20, description: "페이지당 건수(최대 50)" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "size의 별칭(최대 50)" },
      },
    },
  },
  {
    name: "search_rentals",
    description: "서울·경기도 상업용 건물 임대 매물(전세·월세)을 조건으로 검색한다. 가입 후 무료. 보증금·월세·관리비는 원(KRW) 단위이며 주소는 동 단위, 위치는 추정 좌표이다.",
    inputSchema: {
      type: "object",
      properties: {
        districts: { type: "array", items: { type: "string" }, description: "서울 자치구·경기도 시군구(예: 강남구, 마포구, 수원시 팔달구)" },
        dong: { type: "string", description: "법정동 이름 일부" },
        q: { type: "string", description: "주소·동·매물특징·매물번호 검색어" },
        deal_type: { type: "string", enum: ["전세", "월세"], description: "거래 유형(전세/월세)" },
        min_deposit_won: { type: "integer", description: "보증금 하한(원)" },
        max_deposit_won: { type: "integer", description: "보증금 상한(원)" },
        min_monthly_rent_won: { type: "integer", description: "월세 하한(원)" },
        max_monthly_rent_won: { type: "integer", description: "월세 상한(원)" },
        min_area_m2: { type: "number", description: "최소 면적(㎡, 전용면적 우선)" },
        max_area_m2: { type: "number", description: "최대 면적(㎡)" },
        sort: { type: "string", enum: ["deposit", "rent", "area", "recent"], default: "deposit", description: "정렬 기준" },
        page: { type: "integer", minimum: 1, default: 1, description: "페이지 번호" },
        size: { type: "integer", minimum: 1, maximum: 50, default: 20, description: "페이지당 건수(최대 50)" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "size의 별칭(최대 50)" },
      },
    },
  },
  {
    name: "list_auctions",
    description: "법원경매 물건 목록을 조회한다. 가입 후 무료.",
    inputSchema: {
      type: "object",
      properties: {
        districts: { type: "array", items: { type: "string" } },
        usages: { type: "array", items: { type: "string" } },
        zones: { type: "array", items: { type: "string" } },
        kind: { type: "string", enum: ["land", "building"] },
        deal_type: { type: "string", enum: ["whole", "floor", "unit", "land"] },
        sale_kind: { type: "string", enum: ["whole", "share", "bundle"] },
        min_price_won: { type: "integer" },
        max_price_won: { type: "integer" },
        max_bid_rate: { type: "number" },
        min_fail_count: { type: "integer" },
        max_fail_count: { type: "integer" },
        min_area_m2: { type: "number" },
        max_area_m2: { type: "number" },
        sale_from: { type: "string", description: "YYYY-MM-DD" },
        sale_to: { type: "string", description: "YYYY-MM-DD" },
        q: { type: "string" },
        sort: { type: "string", enum: ["sale", "price", "price_desc", "fail", "area"] },
        page: { type: "integer", minimum: 1, default: 1 },
        size: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
    },
  },
  {
    name: "get_auction",
    description: "법원경매 물건 상세(권리·비고·사진·회차·주변 통계 포함)를 조회한다. 가입 후 무료. 원문(raw)은 반환하지 않는다.",
    inputSchema: {
      type: "object",
      properties: { docid: { type: "string" } },
      required: ["docid"],
    },
  },
  {
    name: "list_onbid",
    description: "온비드 공매 물건 목록을 조회한다. 가입 후 무료.",
    inputSchema: {
      type: "object",
      properties: {
        districts: { type: "array", items: { type: "string" } },
        usages: { type: "array", items: { type: "string" } },
        zones: { type: "array", items: { type: "string" } },
        q: { type: "string" },
        deal_type: { type: "string", enum: ["whole", "floor", "unit", "land"] },
        min_price_won: { type: "integer" },
        max_price_won: { type: "integer" },
        min_area_m2: { type: "number" },
        max_area_m2: { type: "number" },
        sort: { type: "string", enum: ["bid", "price", "price_desc", "appraisal"] },
        page: { type: "integer", minimum: 1, default: 1 },
        size: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
    },
  },
  {
    name: "get_onbid",
    description: "온비드 공매 물건 상세(임대차·등기·점유·감정·결과 이력 포함)를 조회한다. 가입 후 무료.",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string", description: "<물건관리번호> 또는 <물건관리번호>::<공매조건번호>" } },
      required: ["key"],
    },
  },
  {
    name: "get_parcel_basic",
    description: "PNU로 필지의 기본 현황(공식 기준 용도지역·도로폭·보호구역/계획구역 요약)을 조회한다. 가입 후 무료.",
    inputSchema: {
      type: "object",
      properties: { pnu: { type: "string", description: "19자리 PNU" } },
      required: ["pnu"],
    },
  },
  {
    name: "get_parcel_details",
    description: "PNU로 필지의 전체 공부·계획 상세(건축물대장 요약, 토지대장, 지구단위계획 필지값과 근거, 기준선/도로/보호구역)를 조회한다. 가입 후 무료.",
    inputSchema: {
      type: "object",
      properties: { pnu: { type: "string", description: "19자리 PNU" } },
      required: ["pnu"],
    },
  },
  {
    name: "get_nearby_transactions",
    description: "매물 ID 또는 좌표 주변의 거래 참고 사례를 조회한다. 외부 수집 데이터 기반이며 취소 여부는 unconfirmed일 수 있다. source·retrieved_at을 포함한다.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "listing:<번호>, auction:<docid>, onbid:<key> 등" },
        lat: { type: "number" },
        lng: { type: "number" },
        pnu: { type: "string", description: "좌표 조회 시 선택 PNU(19자리)" },
        kind: { type: "string", enum: ["land", "building"] },
      },
    },
  },
  {
    name: "get_commercial",
    description: "자치구 또는 좌표 반경의 상권(매출·유동인구·점포) 추정 데이터를 조회한다. 상권 분석기관 기반 가공 지표이며 source·retrieved_at을 포함한다.",
    inputSchema: {
      type: "object",
      properties: {
        district: { type: "string", description: "서울 자치구" },
        lat: { type: "number" },
        lng: { type: "number" },
        radius: { type: "integer", minimum: 100, maximum: 3000, default: 500 },
      },
    },
  },
];
const AGENT_TOOL_TITLES: Record<string, string> = {
  search_listings: "Search Commercial Sale Listings",
  search_rentals: "Search Commercial Rentals",
  list_auctions: "List Court Auctions",
  get_auction: "Get Court Auction Detail",
  list_onbid: "List Onbid Auctions",
  get_onbid: "Get Onbid Auction Detail",
  get_parcel_basic: "Get Parcel Basics",
  get_parcel_details: "Get Parcel Records",
  get_nearby_transactions: "Get Nearby Transactions",
  get_commercial: "Get Commercial Area Data",
};
const AGENT_TOOLS_META = AGENT_TOOLS.map((tool: any) => ({
  ...tool,
  title: AGENT_TOOL_TITLES[tool.name] || tool.name,
  annotations: {
    title: AGENT_TOOL_TITLES[tool.name] || tool.name,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
}));
async function agentCallTool(name: string, args: Record<string, unknown>) {
  switch (name) {
    case "search_listings": return agentSearchListings(args);
    case "search_rentals": return agentSearchRentals(args);
    case "list_auctions": return agentListAuctions(args);
    case "get_auction": return agentGetAuction(String(args.docid ?? ""));
    case "list_onbid": return agentListOnbid(args);
    case "get_onbid": return agentGetOnbid(String(args.key ?? ""));
    case "get_parcel_basic": return agentParcelBasic(String(args.pnu ?? ""));
    case "get_parcel_details": return agentParcelDetails(String(args.pnu ?? ""));
    case "get_nearby_transactions": return agentNearbyTransactions(args);
    case "get_commercial": return agentCommercial(args);
    default: throw new Error(`unknown tool: ${name}`);
  }
}
async function agentHandleMcp(request: Request): Promise<Response> {
  if (request.method !== "POST") return agentJson({ error: "method not allowed" }, 405);
  let payload: any;
  try { payload = await request.json(); } catch { return agentJson({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
  const id = payload?.id ?? null;
  const method = String(payload?.method ?? "");
  if (!id && (method === "notifications/initialized" || method.startsWith("notifications/"))) {
    return new Response(null, { status: 202, headers: agentCorsHeaders(false) });
  }
  if (method === "initialize") {
    return agentJson({
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: payload?.params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "teojabi-agent", version: "0.1.0" },
      },
    });
  }
  if (method === "ping") return agentJson({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") return agentJson({ jsonrpc: "2.0", id, result: { tools: AGENT_TOOLS_META } });
  if (method === "tools/call") {
    const name = String(payload?.params?.name ?? "");
    const hasKey = Boolean(agentBearer(request));
    if (hasKey) {
      const auth = await agentRequireAuth(request);
      if (!auth.ok) {
        return agentJson({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32001,
            message: String(auth.body.message || "authentication required"),
            data: { status: auth.status, signup_url: AGENT_SIGNUP_URL },
          },
        }, auth.status);
      }
    }
    const args = payload?.params?.arguments && typeof payload.params.arguments === "object" ? payload.params.arguments : {};
    try {
      const result = await agentCallTool(name, args);
      return agentJson({
        jsonrpc: "2.0", id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
          isError: false,
        },
      });
    } catch (error) {
      return agentJson({
        jsonrpc: "2.0", id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ status: "error", message: error instanceof Error ? error.message : "tool failed" }) }],
          isError: true,
        },
      });
    }
  }
  return agentJson({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }, 200);
}
function agentOpenApi(): Record<string, unknown> {
  return {
    openapi: "3.0.3",
    info: {
      title: "Teojabi Agent API (Phase 1 free)",
      version: "0.1.0",
      description: "서울·경기도 상업용 부동산 매물·임대·경매·공매·필지 기본 조회. 무료 읽기 전용. 모든 응답에 출처·수집시각·신선도·검증 필요 표시가 포함된다.",
    },
    servers: [{ url: "https://tvrfrgozfoiucoeojrta.supabase.co/functions/v1/data/agent" }],
    paths: {
      "/api/search-listings": { get: { summary: "매물 검색(무료)", parameters: ["districts", "dong", "q", "budget_won", "kind", "min_area_m2", "max_area_m2", "zones", "min_road_width_m", "sort", "page", "size"].map((name) => ({ name, in: "query", schema: { type: "string" } })) } },
      "/api/rentals": { get: { summary: "임대 매물(전세·월세) 검색(무료)" } },
      "/api/auctions": { get: { summary: "법원경매 목록(무료)" } },
      "/api/auctions/{docid}": { get: { summary: "법원경매 기본 상세(무료)" } },
      "/api/onbid": { get: { summary: "온비드 공매 목록(무료)" } },
      "/api/onbid/{key}": { get: { summary: "온비드 공매 기본 상세(무료)" } },
      "/api/parcel-basic/{pnu}": { get: { summary: "필지 기본 현황(무료)" } },
      "/api/parcel-details/{pnu}": { get: { summary: "필지 공부·계획 상세(가입 후 무료)" } },
      "/api/nearby-transactions": { get: { summary: "주변 실거래 참고 사례(디스코, 제3자)" } },
      "/api/commercial": { get: { summary: "상권 추정 데이터" } },
    },
    "x-mcp-endpoint": "/mcp",
    "x-disclaimer": AGENT_DISCLAIMER,
  };
}
async function agentHandle(request: Request, url: URL, path: string, cacheable: boolean): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: agentCorsHeaders(false) });
  const limit = takeRateLimit(request, "agent", 120, 60_000);
  if (!limit.ok) {
    return agentJson({ status: "error", message: "Too many requests" }, 429, false, rateLimitHeaders(limit));
  }
  const extra = rateLimitHeaders(limit);
  try {
    if (path === "/agent/mcp") return await agentHandleMcp(request);
    if (path === "/agent/openapi.json") return agentJson(agentOpenApi());
    if (path === "/agent/llms.txt") {
      return agentText([
        "# Teojabi Agent API & MCP",
        "",
        "> Teojabi (터잡이) is a Korean commercial real estate data platform. AI agents query Seoul and Gyeonggi commercial building and land data through a free MCP server and REST API. Free during beta with a signup-issued API key; no usage billing or credits.",
        "",
        "## Endpoints",
        `MCP endpoint (Streamable HTTP JSON-RPC): ${new URL("/functions/v1/data/agent/mcp", Deno.env.get("SUPABASE_URL") || "https://tvrfrgozfoiucoeojrta.supabase.co").toString()}`,
        `OpenAPI: ${new URL("/functions/v1/data/agent/openapi.json", Deno.env.get("SUPABASE_URL") || "https://tvrfrgozfoiucoeojrta.supabase.co").toString()}`,
        "Auth header: Authorization: Bearer <API key>",
        "",
        "## Pages",
        "Signup / API key / setup (Korean): https://teojabi.com/agent.html",
        "English overview: https://teojabi.com/agent-en.html",
        "High-intent Q&A: https://teojabi.com/agent-faq.html",
        "Data hub: https://teojabi.com/data/",
        "Site llms.txt: https://teojabi.com/llms.txt",
        "",
        "## MCP tools (tools/list, tools/call)",
        "- search_listings: sale listings by district, dong, budget (KRW), usage, land area, use zone, road width",
        "- search_rentals: commercial jeonse and monthly rent listings (deposit, monthly rent, maintenance fee in KRW)",
        "- list_auctions / get_auction: court auction list and detail",
        "- list_onbid / get_onbid: Onbid public sale list and detail",
        "- get_parcel_basic / get_parcel_details: parcel, building/land register and district-unit-plan records",
        "- get_nearby_transactions / get_commercial: nearby transaction references and commercial-area estimates",
        "- save_to_favorites: save items to the signed-in user favorites (NestJS API)",
        "",
        "## Data contract and caveats",
        "- Every data response includes: source, retrieved_at, updated_at, freshness_status, verification_required, disclaimer",
        "- Freshness threshold for external collected data: 72 hours",
        "- Teojabi does not provide rights analysis, final bid-price recommendations or investment advice",
        AGENT_DISCLAIMER,
        "Last updated: 2027-01-02",
      ].join("\n"));
    }
    if (request.method !== "GET" && request.method !== "HEAD") return agentJson({ status: "invalid" }, 405);
    const params = url.searchParams;
    if (path === "/agent/api/health") return agentJson({ status: "ready", at: new Date().toISOString() }, 200, false, extra);
    const auth = await agentRequireAuth(request);
    if (!auth.ok) return agentJson(auth.body, auth.status, false, extra);
    if (path === "/agent/api/search-listings") {
      return agentJson(await agentSearchListings(agentQueryArgs(params)), 200, cacheable, extra);
    }
    if (path === "/agent/api/rentals") {
      return agentJson(await agentSearchRentals(agentQueryArgs(params)), 200, cacheable, extra);
    }
    if (path === "/agent/api/auctions") {
      return agentJson(await agentListAuctions(agentQueryArgs(params)), 200, cacheable, extra);
    }
    if (path.startsWith("/agent/api/auctions/")) {
      return agentJson(await agentGetAuction(decodeURIComponent(path.slice("/agent/api/auctions/".length))), 200, false, extra);
    }
    if (path === "/agent/api/onbid") {
      return agentJson(await agentListOnbid(agentQueryArgs(params)), 200, cacheable, extra);
    }
    if (path.startsWith("/agent/api/onbid/")) {
      return agentJson(await agentGetOnbid(decodeURIComponent(path.slice("/agent/api/onbid/".length))), 200, false, extra);
    }
    if (path.startsWith("/agent/api/parcel-basic/")) {
      return agentJson(await agentParcelBasic(decodeURIComponent(path.slice("/agent/api/parcel-basic/".length))), 200, false, extra);
    }
    if (path.startsWith("/agent/api/parcel-details/")) {
      return agentJson(await agentParcelDetails(decodeURIComponent(path.slice("/agent/api/parcel-details/".length))), 200, false, extra);
    }
    if (path === "/agent/api/nearby-transactions") {
      return agentJson(await agentNearbyTransactions(agentQueryArgs(params)), 200, false, extra);
    }
    if (path === "/agent/api/commercial") {
      return agentJson(await agentCommercial(agentQueryArgs(params)), 200, false, extra);
    }
    return agentJson({ status: "not-found" }, 404, false, extra);
  } catch (error) {
    return agentJson({ status: "error", message: error instanceof Error ? error.message : "agent request failed" }, 502, false, extra);
  }
}

Deno.serve(async (request: Request) => {
  const requestUrl = new URL(request.url);
  const routePath = requestUrl.pathname.replace(/^.*\/data(?=\/|$)/, "") || "/";
  // 에이전트 전용 경로: 기존 웹 Origin/봇 가드와 분리하고 자체 rate limit을 적용한다.
  if (routePath === "/agent" || routePath.startsWith("/agent/")) {
    return agentHandle(request, requestUrl, routePath, false);
  }
  const origin = request.headers.get("origin");

  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (request.method !== "GET" && request.method !== "HEAD") return json({ status: "invalid" }, 405, origin);

  if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ status: "forbidden" }, 403, origin);
  if (GUARD_ON && !origin && !allowedReferer(request.headers.get("referer"))) {
    return json({ status: "forbidden" }, 403, origin);
  }

  if (isBlockedBot(request)) return json({ status: "forbidden" }, 403, origin);

  const limit = takeRateLimit(request, "data");
  if (!limit.ok) {
    return new Response(JSON.stringify({ status: "error", message: "Too many requests" }), {
      status: 429,
      headers: { ...corsHeaders(origin), ...rateLimitHeaders(limit) },
    });
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/^.*\/data(?=\/|$)/, "");
  const params = url.searchParams;

  if (isPremiumPath(path)) {
    return json({ status: "forbidden", reason: "AUTH_REQUIRED" }, 403, origin);
  }

  try {
    if (path === "/api/health") return json({ status: "ready", at: new Date().toISOString() }, 200, origin);
    if (path === "/api/runtime") {
      return json({ clientId: NAVER_MAP_CLIENT_ID, authMode: "current", accountApiBase: ACCOUNT_API_BASE }, 200, origin);
    }
    if (path === "/api/rentals") {
      return json(await agentSearchRentals(agentQueryArgs(params)), 200, origin);
    }

    const snaps = await loadSnapshots();

    if (path === "/api/neighborhoods") {
      return json({ status: "ready", districts: neighborhoodIndex(snaps) }, 200, origin);
    }
    if (path === "/api/catalog" || path === "/api/recommendations") {
      const data = catalog(snaps);
      const current = browseCatalog(data, params);
      return json({ ...current, suggestions: suggestCatalogChanges(data, params, current) }, 200, origin);
    }
    if (path === "/api/activity") {
      const data = catalog(snaps);
      const total = browseCatalog(data, new URLSearchParams()).totalParcels;
      const inventory = snaps["inventory-summary"];
      const discoActivity = snaps["disco-activity"];
      const tradeUpdatedAt = discoActivity?.changedAt || inventory?.transactionsUpdatedAt || null;
      // 건축물대장 표시 대신 경매·공매 보유 물건 수와 최근 수집일을 집계한다.
      const [auctionRes, onbidRes] = await Promise.all([
        db.from("auction_item").select("crawled_at", { count: "exact" })
          .not("court_code", "is", null)
          .not("usage_name", "ilike", "%아파트%")
          .not("usage_name", "ilike", "%자동차%")
          .not("cancelled", "is", true)
          .not("sale_kind", "eq", "share")
          .not("is_share", "is", true)
          .or("detail_address.is.null,detail_address.not.imatch.[0-9]+[[:space:]]*[층호]")
          .in("deal_type_final", ["whole", "land"])
          .order("crawled_at", { ascending: false })
          .limit(1),
        db.from("onbid_item").select("crawled_at", { count: "exact" })
          .not("cltr_mng_no", "is", null)
          .in("deal_type", ["whole", "land"])
          .order("crawled_at", { ascending: false })
          .limit(1),
      ]);
      const auctionCount = auctionRes.count ?? 0;
      const onbidCount = onbidRes.count ?? 0;
      const auctionAt = auctionRes.data?.[0]?.crawled_at || null;
      const onbidAt = onbidRes.data?.[0]?.crawled_at || null;
      const auctionUpdatedAt = [auctionAt, onbidAt].filter(Boolean).sort().pop() || null;
      return json({
        mode: "inventory",
        listingTotal: total,
        observedAt: inventory?.observedAt,
        items: [
          { label: "건축물대장", value: inventory?.buildings ?? null, unit: "건", updatedAt: inventory?.buildingsUpdatedAt || null, note: "서울 건축물대장 표제부·총괄표제부 보유 기록 · 월별 갱신" },
          { label: "실거래", value: inventory?.transactions ?? null, unit: "건", updatedAt: tradeUpdatedAt, note: "보유한 실거래 자료" },
          { label: "경매·공매", value: auctionCount + onbidCount, unit: "건", updatedAt: auctionUpdatedAt, note: "서울 경매·공매 보유 물건(건물 통·토지)" },
        ],
      }, 200, origin);
    }
    if (path.startsWith("/api/parcels/")) {
      const pnu = decodeURIComponent(path.slice("/api/parcels/".length));
      if (!/^\d{19}$/.test(pnu)) return json({ status: "missing" }, 404, origin);
      const data = catalog(snaps);
      if (!data.rows.some((row: any) => row.pnu === pnu)) return json({ status: "missing" }, 404, origin);
      const { data: result, error } = await db.rpc("teojabi_parcel", { p_pnu: pnu });
      if (error) throw error;
      return json(result, 200, origin);
    }
    if (path.startsWith("/api/parcel-context/")) {
      const pnu = decodeURIComponent(path.slice("/api/parcel-context/".length));
      if (!/^11\d{17}$/.test(pnu)) return json({ status: "error" }, 400, origin);
      const { data: raw, error } = await db.rpc("teojabi_parcel_context", { p_pnu: pnu });
      if (error) throw error;
      const planRows = (raw && raw.plans && raw.plans.rows) || [];
      const names = [];
      for (const row of planRows) { for (const key of ["dgmName", "name"]) { const v = row[key]; if (typeof v === "string" && v.trim()) { names.push(v.trim()); break; } } }
      const farNames = [...new Set(names)].sort().slice(0, 20);
      if (farNames.length) {
        const { data: sources } = await db.rpc("teojabi_district_sources", { p_names: farNames });
        const byName = new Map();
        for (const item of ((sources && sources.rows) || [])) if (!byName.has(item.dgmName)) byName.set(item.dgmName, item);
        const mergeKeys = ["baseNoticeNo","baseNoticeDate","baseNoticeName","baseNoticeUrl","originNoticeNo","originNoticeDate","latestNoticeNo","latestNoticeDate","repKind","repGroup","repName","repUrl","repDate","repUsed","guidelines"];
        for (const row of planRows) { const item = byName.get(row.dgmName); if (!item) continue; for (const k of mergeKeys) row[k] = item[k]; }
        const { data: far } = await db.rpc("teojabi_far", { p_names: farNames });
        raw.far = far;
      } else {
        raw.far = { status: "mismatch", rows: [] };
      }
      raw.recap = { status: "skipped", rows: [] };
      raw.buildings = { status: "skipped", rows: [] };
      await attachParcelDistrict(db, raw);
      return json(buildParcelContext(pnu, raw), 200, origin);
    }
    if (path.startsWith("/api/parcel-documents/")) {
      const pnu = decodeURIComponent(path.slice("/api/parcel-documents/".length));
      if (!/^11\d{17}$/.test(pnu)) return json({ status: "error" }, 400, origin);
      const { data: listingAddressData } = await db.rpc("teojabi_address", { p_pnu: pnu });
      const listingAddress = String(listingAddressData || "");
      let address = listingAddress.replace(/\s+/g, " ").trim();
      address = address.replace(/^서울시 /, "서울특별시 ");
      address = address.replace(/번지$/, "").trim();
      const addresses = address ? [...new Set([address, address + "번지", listingAddress])] : [];
      const parts = address.split(/\s+/).filter(Boolean);
      const district = parts.find((p) => p.endsWith("구") || p.endsWith("군")) || "";
      const neighborhood = parts.find((p) => ["동", "가", "읍", "면"].some((s) => p.endsWith(s))) || "";
      let lotPair = null, mainPair = null, subPair = null, patterns = null;
      const mainLot = String(Number(pnu.slice(11, 15)));
      const subLot = String(Number(pnu.slice(15, 19)));
      const lotText = subLot === "0" ? mainLot : mainLot + "-" + subLot;
      lotPair = [lotText, lotText + "번지"];
      mainPair = [mainLot, mainLot.padStart(4, "0")];
      subPair = [subLot, subLot.padStart(4, "0")];
      if (district && neighborhood) patterns = ["%" + district + "%" + neighborhood + "% " + lotText, "%" + district + "%" + neighborhood + "% " + lotText + "번지"];
      const { data: registers, error: regErr } = await db.rpc("teojabi_registers", {
        p_source_id: pnu, p_pnu: pnu, p_address: address, p_district: district || null, p_neighborhood: neighborhood || null,
        p_addresses: addresses, p_lot_pair: lotPair, p_main_pair: mainPair, p_sub_pair: subPair, p_patterns: patterns,
      });
      if (regErr) throw regErr;
      const { data: land, error: landErr } = await db.rpc("teojabi_land_record", { p_source_id: pnu, p_pnu: pnu, p_address: address });
      if (landErr) throw landErr;
      const listing = { id: pnu, sourceId: pnu, pnu, address: registers.address };
      const result = {
        status: "ready", pnu, address: registers.address,
        building: buildBuildingRecords(listing, registers),
        land: normalizeLandRecord({ ...listing, areaM2: null }, land),
        registry: { status: "external", url: DOCUMENT_LINKS.registry },
      };
      return json(result, 200, origin);
    }
    if (path.startsWith("/api/risk/") || path.startsWith("/api/site-context/") || path.startsWith("/api/building-records/") || path.startsWith("/api/land-record/")) {
      const compact = path.startsWith("/api/site-context/");
      const registers = path.startsWith("/api/building-records/");
      const land = path.startsWith("/api/land-record/");
      const operation = land ? "land-record" : registers ? "registers" : compact ? "context" : "risk";
      const id = decodeURIComponent(path.slice(land ? "/api/land-record/".length : registers ? "/api/building-records/".length : compact ? "/api/site-context/".length : "/api/risk/".length));
      const validId = /^(?:(?:naver|naver-land):\d{1,30}|premium:[a-f0-9-]{36})$/.test(id) || /^auction:[A-Za-z0-9]{4,40}$/.test(id) || /^onbid:[A-Za-z0-9:._-]{4,80}$/.test(id);
      if (!validId) return json({ status: "missing" }, 404, origin);
      const data = catalog(snaps);
      const listing = await findListingEdge(db, data, id);
      if (!listing) return json({ status: "missing" }, 404, origin);
      const ref = parseRef(listing.address, listing.pnu);
      let raw;
      if (land) {
        const { data: landRaw, error } = await db.rpc("teojabi_land_record", { p_source_id: listing.sourceId, p_pnu: listing.pnu, p_address: ref.address });
        if (error) throw error;
        raw = landRaw;
      } else {
        let recap = { status: "skipped", rows: [] }, buildings = { status: "skipped", rows: [] };
        if (operation !== "context") {
          const { data: reg, error } = await db.rpc("teojabi_registers", {
            p_source_id: listing.sourceId, p_pnu: listing.pnu, p_address: ref.address,
            p_district: ref.district || null, p_neighborhood: ref.neighborhood || null,
            p_addresses: ref.addresses, p_lot_pair: ref.lotPair, p_main_pair: ref.mainPair, p_sub_pair: ref.subPair, p_patterns: ref.patterns,
          });
          if (error) throw error;
          recap = reg.recap; buildings = reg.buildings;
        }
        raw = { sourceId: listing.sourceId, address: ref.address, pnu: listing.pnu, observedAt: new Date().toISOString(), recap, buildings };
        if (operation !== "registers") {
          const { data: ctx, error } = await db.rpc("teojabi_parcel_context", { p_pnu: listing.pnu });
          if (error) throw error;
          raw.road = ctx.road; raw.parcel = ctx.parcel; raw.plans = ctx.plans;
          raw.education = ctx.education; raw.tourism = ctx.tourism; raw.heritage = ctx.heritage;
          await attachDistrictPlan(db, raw);
        }
      }
      const result = land ? normalizeLandRecord(listing, raw) : registers ? buildBuildingRecords(listing, raw) : buildRiskReview(listing, raw);
      const body = compact && result.status !== "error" ? { status: (result.road && result.road.status === "error") ? "partial" : result.status, zones: result.zones, road: result.road, districtParcel: result.districtParcel } : result;
      return json(body, result.status === "error" ? 503 : 200, origin);
    }
    if (path === "/api/site-parcels") {
      let query = null;
      if (params.has("pnu")) query = { pnu: params.get("pnu") };
      else if (params.has("address")) query = { address: params.get("address") };
      else if (params.has("lat") && params.has("lng")) query = { lat: Number(params.get("lat")), lng: Number(params.get("lng")) };
      if (!query) return json({ status: "error" }, 400, origin);
      const { data: siteRaw, error } = await db.rpc("teojabi_site_parcels", { p_query: query });
      if (error) throw error;
      return json(normalizeSiteParcels(siteRaw), 200, origin);
    }
    if (path.startsWith("/api/nearby-transactions/")) {
      const id = decodeURIComponent(path.slice("/api/nearby-transactions/".length));
      const validId = /^(?:(?:naver|naver-land):\d{1,30}|premium:[a-f0-9-]{36})$/.test(id) || /^auction:[A-Za-z0-9]{4,40}$/.test(id) || /^onbid:[A-Za-z0-9:._-]{4,80}$/.test(id);
      if (!validId) return json({ status: "missing", cases: [] }, 404, origin);
      const data = catalog(snaps);
      let listing = await findListingEdge(db, data, id)
        .catch((error: unknown) => { if (id.startsWith("onbid:")) return null; throw error; });
      if (!listing) {
        const lat = Number(params.get("lat")), lng = Number(params.get("lng"));
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          let pnu = /^\d{19}$/.test(params.get("pnu") || "") ? params.get("pnu") : null;
          if (!pnu) {
            try { const { data: near } = await db.rpc("teojabi_nearest_parcel", { p_lat: lat, p_lng: lng }); if (near && near.status === "ready" && near.pnu && near.distanceM <= 150) pnu = near.pnu; } catch (_e) {}
          }
          listing = { id, source: id.split(":")[0], sourceId: id.split(":").slice(1).join(":"), sourceUrl: "", district: "", neighborhood: "", address: "", pnu, position: { lat, lng }, priceWon: null, areaM2: null, floorAreaM2: null, kind: "building", origin: id.split(":")[0] };
        } else {
          return json({ status: "missing", cases: [] }, 404, origin);
        }
      }
      const { data: txRaw, error } = await db.rpc("teojabi_nearby_transactions", { p_query: listing.position });
      if (error) throw error;
      if (!txRaw || txRaw.status !== "ready") throw new Error("Nearby data unavailable");
      const adapted = adaptDiscoRows(txRaw.rows, listing, listing.position, DISCO_CONTRACT);
      const result = nearbyTransactions(listing, adapted.records, adapted.context, { matchKind: false, onePerParcel: true });
      for (const item of result.cases) item.address = data.rows.find((row) => row.pnu === item.pnu && row.address)?.address || null;
      return json({ ...result, listingId: id }, 200, origin);
    }
    if (path === "/api/commercial") {
      const gu = (params.get("gu") || "").trim();
      const lat = Number(params.get("lat")), lng = Number(params.get("lng")), radius = Number(params.get("radius")) || 500;
      if (!gu && (!Number.isFinite(lat) || !Number.isFinite(lng))) return json({ status: "missing" }, 400, origin);
      const { data: com, error } = await db.rpc("teojabi_commercial", { p_query: gu ? { gu } : { lat, lng, radius } });
      if (error) throw error;
      return json(com, com && com.status === "error" ? 503 : 200, origin);
    }
    if (path === "/api/commercial-areas") {
      const { data: areas, error } = await db.rpc("teojabi_commercial_areas", { p_query: {} });
      if (error) throw error;
      return json(areas, 200, origin);
    }
    if (path === "/api/surrounding") {
      const lat = Number(params.get("lat")), lng = Number(params.get("lng"));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return json({ status: "missing" }, 400, origin);
      const radius = Math.max(100, Math.min(3000, Number(params.get("radius")) || 1000));
      const { data: sur, error } = await db.rpc("teojabi_surrounding", { p_query: { lat, lng, radius } });
      if (error) throw error;
      if (!sur || sur.status !== "ready") return json(sur || { status: "missing" }, 200, origin);
      const merged = new Map(), order = [];
      for (const r of (sur.rows || [])) {
        const kind = r.type, name = r.name;
        const key = kind === "????" ? kind + "|" + String(name || "").slice(0, 2) : kind + "|" + String(name || "");
        const item = { type: kind, name, gu: r.gu || "", dong: r.dong || "", status: r.status || "", detail: r.detail || "",
          areaM2: r.areaM2 == null ? null : Number(r.areaM2), date: r.date || "", distanceM: r.distanceM == null ? null : Math.round(Number(r.distanceM)) };
        if (!merged.has(key)) { merged.set(key, item); order.push(key); }
        else {
          const prev = merged.get(key);
          if (kind === "????" && item.detail && !prev.detail.includes(item.detail)) {
            const lines = new Set(prev.detail.split("?")); lines.add(item.detail);
            prev.detail = [...lines].sort().join("?");
          } else if (kind === "????") {
            prev.areaM2 = Math.max(prev.areaM2 || 0, item.areaM2 || 0) || null;
          }
        }
      }
      const projects = [], counts = {};
      for (const key of order) {
        const item = merged.get(key), kind = item.type;
        if ((counts[kind] || 0) >= 3) continue;
        counts[kind] = (counts[kind] || 0) + 1;
        projects.push(item);
      }
      return json({ status: "ready", basis: { radiusM: radius, locationQuality: "listing-coords" }, projects, source: "??? ?????" }, 200, origin);
    }
    return json({ status: "not-found" }, 404, origin);
  } catch (_error) {
    return json({ status: "error", message: "데이터를 불러오지 못했습니다." }, 503, origin);
  }
});
