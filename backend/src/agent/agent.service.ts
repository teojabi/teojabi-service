import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { validateItem } from '../discovery/discovery.validation';

const DISCLAIMER = '공시·원문 기반 사실 요약이며, 실제 거래·입찰 전 공식 등기/현장 확인이 필요합니다.';
const AGENT_SIGNUP_URL = 'https://teojabi.com/agent.html';
const FRESH_MS = 72 * 60 * 60 * 1000;

type AgentAuth =
  | { ok: true; keyId: string; userId: string; callsToday: number | null }
  | { ok: false; status: number; body: Record<string, unknown> };

function envPositiveInt(value: string | undefined, fallback: number) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
function num(value: unknown): number | null {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function int(value: unknown, fallback: number | null = null): number | null {
  const n = num(value);
  return n == null ? fallback : Math.trunc(n);
}
function freshness(value: unknown): string {
  if (value == null || value === '') return 'unknown';
  let text = String(value).trim().replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/.test(text)) text += '+09:00';
  const t = Date.parse(text);
  if (!Number.isFinite(t)) return 'unknown';
  const diff = Date.now() - t;
  if (diff < -60 * 60 * 1000) return 'unknown';
  return diff <= FRESH_MS ? 'fresh' : 'stale';
}
function formatWon(value: unknown): string | null {
  const n = num(value);
  if (n == null || n <= 0) return null;
  const won = Math.round(n);
  const comma = (v: number) => v.toLocaleString('ko-KR');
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
function pnuValue(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9]{19}$/.test(value) ? value : null;
}
function limitArray(value: unknown, max: number) {
  return Array.isArray(value) ? value.slice(0, max) : value ?? null;
}
function arrayLength(value: unknown) {
  return Array.isArray(value) ? value.length : 0;
}
function parseRef(address: string, pnu: string | null) {
  let normalized = String(address || '').replace(/\s+/g, ' ').trim();
  normalized = normalized.replace(/^서울시 /, '서울특별시 ').replace(/번지$/, '').trim();
  const addresses = normalized ? [...new Set([normalized, normalized + '번지', String(address || '')].filter(Boolean))] : [];
  const parts = normalized.split(/\s+/).filter(Boolean);
  const district = parts.find((p) => p.endsWith('구') || p.endsWith('군')) || '';
  const neighborhood = parts.find((p) => ['동', '가', '읍', '면'].some((s) => p.endsWith(s))) || '';
  let lotPair: string[] | null = null;
  let mainPair: string[] | null = null;
  let subPair: string[] | null = null;
  let patterns: string[] | null = null;
  if (pnu && /^11\d{17}$/.test(pnu)) {
    const mainLot = String(Number(pnu.slice(11, 15)));
    const subLot = String(Number(pnu.slice(15, 19)));
    const lotText = subLot === '0' ? mainLot : `${mainLot}-${subLot}`;
    lotPair = [lotText, `${lotText}번지`];
    mainPair = [mainLot, mainLot.padStart(4, '0')];
    subPair = [subLot, subLot.padStart(4, '0')];
    if (district && neighborhood) {
      patterns = [`%${district}%${neighborhood}% ${lotText}`, `%${district}%${neighborhood}% ${lotText}번지`];
    }
  }
  return { address: normalized, addresses, district, neighborhood, lotPair, mainPair, subPair, patterns };
}

@Injectable()
export class AgentService {
  private readonly supabaseUrl: string;
  private readonly serviceKey: string;
  private readonly minuteLimit: number;
  private readonly dailyLimit: number;
  private readonly minuteBuckets = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly config: ConfigService) {
    this.supabaseUrl = (this.config.get<string>('SUPABASE_URL') || '').replace(/\/$/, '');
    this.serviceKey = this.config.get<string>('SUPABASE_SERVICE_ROLE_KEY') || '';
    this.minuteLimit = envPositiveInt(this.config.get<string>('AGENT_KEY_MINUTE_LIMIT'), 60);
    this.dailyLimit = envPositiveInt(this.config.get<string>('AGENT_KEY_DAILY_LIMIT'), 1000);
  }

  private hash(value: string) {
    return createHash('sha256').update(value).digest('hex');
  }
  private authHeaders() {
    return {
      apikey: this.serviceKey,
      Authorization: `Bearer ${this.serviceKey}`,
      'Content-Type': 'application/json',
    };
  }
  private async rpc<T = any>(name: string, body: Record<string, unknown>): Promise<T> {
    if (!this.supabaseUrl || !this.serviceKey) throw new Error('SUPABASE configuration is missing');
    const response = await fetch(`${this.supabaseUrl}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error(payload?.message || `rpc ${name} failed (${response.status})`);
    }
    return payload as T;
  }
  private async edge(fn: string, path: string, params?: URLSearchParams): Promise<any> {
    const url = new URL(`${this.supabaseUrl}/functions/v1/${fn}${path}`);
    if (params) {
      for (const [key, value] of params.entries()) url.searchParams.append(key, value);
    }
    const response = await fetch(url, {
      headers: {
        Origin: 'https://teojabi.com',
        Referer: 'https://teojabi.com/',
        'User-Agent': 'teojabi-agent/1.0',
        Accept: 'application/json',
      },
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new Error(payload?.message || `edge ${fn} failed (${response.status})`);
    return payload;
  }
  private async latestColumn(table: string, column: string): Promise<string | null> {
    const response = await fetch(`${this.supabaseUrl}/rest/v1/${table}?select=${column}&order=${column}.desc&limit=1`, {
      headers: this.authHeaders(),
    });
    if (!response.ok) return null;
    const rows = await response.json().catch(() => []);
    return Array.isArray(rows) && rows[0] ? rows[0][column] ?? null : null;
  }
  private minuteOk(keyId: string) {
    const now = Date.now();
    if (this.minuteBuckets.size >= 5000) {
      for (const [key, bucket] of this.minuteBuckets) {
        if (bucket.resetAt <= now) this.minuteBuckets.delete(key);
      }
    }
    let bucket = this.minuteBuckets.get(keyId);
    if (!bucket || bucket.resetAt <= now) bucket = { count: 0, resetAt: now + 60000 };
    bucket.count += 1;
    this.minuteBuckets.set(keyId, bucket);
    return bucket.count <= this.minuteLimit;
  }
  async authenticate(request: any): Promise<AgentAuth> {
    const raw = String(request?.headers?.authorization || '');
    const match = raw.match(/^Bearer\s+(.+)$/i);
    const token = (match ? match[1] : String(request?.headers?.['x-api-key'] || '')).trim();
    if (!token || !token.startsWith('tj_live_')) {
      return {
        ok: false,
        status: 401,
        body: {
          status: 'auth-required',
          message: '가입 후 무료 API 키를 발급받아 Authorization: Bearer <키>로 호출하세요.',
          signup_url: AGENT_SIGNUP_URL,
        },
      };
    }
    const verified = await this.rpc<any>('teojabi_agent_api_key_verify', { p_key_hash: this.hash(token) });
    if (!verified || verified.status !== 'ok') {
      return {
        ok: false,
        status: 401,
        body: {
          status: 'auth-required',
          message: '유효하지 않거나 해지된 API 키입니다. 안내 페이지에서 새 키를 발급받으세요.',
          signup_url: AGENT_SIGNUP_URL,
        },
      };
    }
    const keyId = String(verified.key_id);
    const callsToday = verified.calls_today == null ? null : Number(verified.calls_today);
    if (callsToday != null && callsToday > this.dailyLimit) {
      return {
        ok: false,
        status: 429,
        body: {
          status: 'rate-limited',
          message: `API 키 일일 호출 한도(${this.dailyLimit}회)를 초과했습니다. 내일(한국시간) 다시 시도해 주세요.`,
        },
      };
    }
    if (!this.minuteOk(keyId)) {
      return {
        ok: false,
        status: 429,
        body: {
          status: 'rate-limited',
          message: `API 키 분당 호출 한도(${this.minuteLimit}회)를 초과했습니다. 잠시 후 다시 시도해 주세요.`,
        },
      };
    }
    return { ok: true, keyId, userId: String(verified.user_id), callsToday };
  }
  private contract<T extends Record<string, unknown>>(payload: T, source: string, updatedAt: unknown) {
    return {
      ...payload,
      source,
      retrieved_at: updatedAt ?? null,
      updated_at: updatedAt ?? null,
      freshness_status: freshness(updatedAt),
      verification_required: true,
      disclaimer: DISCLAIMER,
    };
  }
  async searchListings(args: Record<string, any> = {}) {
    const size = Math.max(1, Math.min(50, int(args.size ?? args.limit, 20) ?? 20));
    const page = Math.max(1, int(args.page, 1) ?? 1);
    return this.rpc<any>('teojabi_agent_search_listings', {
      p_districts: Array.isArray(args.districts) ? args.districts : null,
      p_dong: args.dong ?? null,
      p_q: args.q ?? null,
      p_budget_won: int(args.budget_won, null),
      p_kind: args.kind ?? null,
      p_min_area_m2: num(args.min_area_m2),
      p_max_area_m2: num(args.max_area_m2),
      p_zones: Array.isArray(args.zones) ? args.zones : null,
      p_min_road_width_m: num(args.min_road_width_m),
      p_sort: args.sort ?? 'price',
      p_page: page,
      p_size: size,
      p_exclude_education: args.exclude_education === true,
      p_exclude_heritage: args.exclude_heritage === true,
      p_only_tourism: args.only_tourism === true,
      p_only_tourist_special: args.only_tourist_special === true,
    });
  }
  async searchRentals(args: Record<string, any> = {}) {
    const size = Math.max(1, Math.min(50, int(args.size ?? args.limit, 20) ?? 20));
    const page = Math.max(1, int(args.page, 1) ?? 1);
    return this.rpc<any>('teojabi_agent_search_rentals', {
      p_districts: Array.isArray(args.districts) ? args.districts : null,
      p_dong: args.dong ?? null,
      p_q: args.q ?? null,
      p_deal_type: args.deal_type ?? null,
      p_min_deposit_won: int(args.min_deposit_won, null),
      p_max_deposit_won: int(args.max_deposit_won, null),
      p_min_monthly_rent_won: int(args.min_monthly_rent_won, null),
      p_max_monthly_rent_won: int(args.max_monthly_rent_won, null),
      p_min_area_m2: num(args.min_area_m2),
      p_max_area_m2: num(args.max_area_m2),
      p_sort: args.sort ?? 'deposit',
      p_page: page,
      p_size: size,
    });
  }
  private pickAuctionRow(row: any) {
    return {
      id: `auction:${row.docid}`,
      source: 'court_auction',
      source_id: String(row.docid),
      court_name: row.court_name ?? null,
      case_no: row.case_no ?? null,
      usage_name: row.usage_name ?? null,
      appraised_amount_won: num(row.appraised_amt),
      appraised_amount_display: formatWon(row.appraised_amt),
      minimum_price_won: num(row.min_price),
      minimum_price_display: formatWon(row.min_price),
      notified_minimum_price_won: num(row.noti_min_price),
      notified_min_price_rate: num(row.noti_min_rate),
      fail_count: num(row.fail_count),
      sale_date: row.sale_date ?? null,
      sale_hour: row.sale_hour ?? null,
      address: row.full_address ?? null,
      pnu: pnuValue(row.pnu),
      district: row.sigu ?? null,
      neighborhood: row.dong ?? null,
      area_m2: num(row.area_max),
      land_area_m2: num(row.land_area_m2),
      building_area_m2: num(row.building_area_m2),
      use_zone: row.use_zone ?? null,
      road_width_m: num(row.road_width_m),
      deal_type: row.deal_type_final ?? row.deal_type ?? null,
      verification_required: true,
    };
  }
  private pickOnbidRow(row: any) {
    return {
      id: row.pbct_cdtn_no ? `onbid:${row.cltr_mng_no}::${row.pbct_cdtn_no}` : `onbid:${row.cltr_mng_no}`,
      source: 'onbid',
      source_id: String(row.cltr_mng_no),
      pbct_cdtn_no: row.pbct_cdtn_no ?? null,
      title: row.cltr_nm ?? null,
      usage_name: row.usg_mcls_nm || row.usg_lcls_nm || row.usg_scls_nm || null,
      appraised_amount_won: num(row.appraised_amt),
      appraised_amount_display: formatWon(row.appraised_amt),
      minimum_bid_price_won: num(row.lowst_bid_prc),
      minimum_bid_price_display: formatWon(row.lowst_bid_prc),
      minimum_bid_rate: num(row.apsl_ctrs_lowst_ratio),
      bid_begin_at: row.bid_begin_dt ?? null,
      bid_end_at: row.bid_end_dt ?? null,
      address: row.full_address ?? null,
      pnu: pnuValue(row.pnu),
      district: row.sigu ?? null,
      neighborhood: row.dong ?? null,
      area_m2: num(row.land_area_m2 ?? row.building_area_m2),
      land_area_m2: num(row.land_area_m2),
      building_area_m2: num(row.building_area_m2),
      use_zone: row.use_zone ?? null,
      road_width_m: num(row.road_width_m),
      deal_type: row.deal_type ?? null,
      verification_required: true,
    };
  }
  private append(params: URLSearchParams, key: string, value: unknown) {
    if (value == null) return;
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      const text = String(item ?? '').trim();
      if (text) params.append(key, text);
    }
  }
  async listAuctions(args: Record<string, any> = {}) {
    const params = new URLSearchParams();
    this.append(params, 'gu', args.districts);
    this.append(params, 'usage', args.usages);
    this.append(params, 'zone', args.zones);
    for (const [target, value] of [
      ['kind', args.kind], ['dealType', args.deal_type], ['saleKind', args.sale_kind],
      ['minPrice', args.min_price_won], ['maxPrice', args.max_price_won], ['maxBidRate', args.max_bid_rate],
      ['minFail', args.min_fail_count], ['maxFail', args.max_fail_count], ['minArea', args.min_area_m2],
      ['maxArea', args.max_area_m2], ['saleFrom', args.sale_from], ['saleTo', args.sale_to],
      ['sort', args.sort ?? 'sale'], ['q', args.q],
    ] as Array<[string, unknown]>) {
      if (value != null && String(value).trim() !== '') params.set(target, String(value).trim());
    }
    params.set('page', String(Math.max(1, int(args.page, 1) ?? 1)));
    params.set('size', String(Math.max(1, Math.min(50, int(args.size, 20) ?? 20))));
    const raw = await this.edge('auction', '/api/auctions', params);
    const updatedAt = await this.latestColumn('auction_item', 'crawled_at');
    const fresh = freshness(updatedAt);
    const rows = Array.isArray(raw?.rows)
      ? raw.rows.map((row: any) => ({ ...this.pickAuctionRow(row), retrieved_at: updatedAt, updated_at: updatedAt, freshness_status: fresh }))
      : [];
    return this.contract({ status: raw?.status ?? 'ready', total: raw?.total ?? rows.length, page: raw?.page ?? 1, size: raw?.size ?? 20, rows }, 'court_auction', updatedAt);
  }
  private pickAuctionDetail(detail: any) {
    if (!detail || typeof detail !== 'object') return null;
    return {
      acquired_rights: detail.acquired_rights ?? null,
      legal_superficies: detail.legal_superficies ?? null,
      item_remark: detail.item_remark ?? null,
      sale_remark: detail.sale_remark ?? null,
      claim_amt: num(detail.claim_amt),
      receipt_date: detail.receipt_date ?? null,
      dividend_deadline: detail.dividend_deadline ?? null,
      senior_mortgage_date: detail.senior_mortgage_date ?? null,
      appraisal_amt: num(detail.appraisal_amt),
      fail_count: num(detail.fail_count),
      min_price: num(detail.min_price),
      sale_date: detail.sale_date ?? null,
      sale_place: detail.sale_place ?? null,
      decision_date: detail.decision_date ?? null,
      cs_name: detail.cs_name ?? null,
      progress_cd: detail.progress_cd ?? null,
      judge_name: detail.judge_name ?? null,
      dept_name: detail.dept_name ?? null,
      dept_tel: detail.dept_tel ?? null,
      exec_tel: detail.exec_tel ?? null,
      obj_address: detail.obj_address ?? null,
      area_m2: num(detail.area_m2),
      pnu: pnuValue(detail.pnu),
      deposit_rate: num(detail.deposit_rate),
      gds_status_cd: detail.gds_status_cd ?? null,
      fetched_at: detail.fetched_at ?? null,
      photos_total: arrayLength(detail.photos),
      photos_omitted: arrayLength(detail.photos) > 0,
      not_registered_buildings: limitArray(detail.not_registered_buildings, 3),
      not_registered_buildings_total: arrayLength(detail.not_registered_buildings),
      objects: limitArray(detail.objects, 2),
      objects_total: arrayLength(detail.objects),
      appraisal_items: limitArray(detail.appraisal_items, 3),
      appraisal_items_total: arrayLength(detail.appraisal_items),
      lots: limitArray(detail.lots, 5),
      lots_total: arrayLength(detail.lots),
      round_history: limitArray(detail.round_history, 5),
      round_history_total: arrayLength(detail.round_history),
      around_stats: detail.around_stats ?? null,
      summary_only: true,
    };
  }
  async getAuction(docid: string) {
    if (!/^[A-Za-z0-9_-]{4,40}$/.test(docid)) return this.contract({ status: 'invalid', reason: 'INVALID_DOCID' }, 'court_auction', null);
    const raw = await this.edge('auction', `/api/auctions/${encodeURIComponent(docid)}`);
    if (raw?.status !== 'ready' || !raw.item) return this.contract({ status: raw?.status ?? 'missing' }, 'court_auction', null);
    const item = raw.item;
    const itemFull = Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'raw'));
    const detail = this.pickAuctionDetail(raw.detail);
    const updatedAt = item.crawled_at ?? null;
    return this.contract({
      status: 'ready',
      item: { ...this.pickAuctionRow(item), retrieved_at: updatedAt, updated_at: updatedAt, freshness_status: freshness(updatedAt) },
      item_full: itemFull,
      detail,
    }, 'court_auction', updatedAt);
  }
  async listOnbid(args: Record<string, any> = {}) {
    const params = new URLSearchParams();
    this.append(params, 'gu', args.districts);
    this.append(params, 'usage', args.usages);
    this.append(params, 'zone', args.zones);
    for (const [target, value] of [
      ['q', args.q], ['prptDivCd', args.property_division_code], ['dealType', args.deal_type],
      ['minPrice', args.min_price_won], ['maxPrice', args.max_price_won], ['minArea', args.min_area_m2],
      ['maxArea', args.max_area_m2], ['sort', args.sort ?? 'bid'],
    ] as Array<[string, unknown]>) {
      if (value != null && String(value).trim() !== '') params.set(target, String(value).trim());
    }
    params.set('page', String(Math.max(1, int(args.page, 1) ?? 1)));
    params.set('size', String(Math.max(1, Math.min(50, int(args.size, 20) ?? 20))));
    const raw = await this.edge('onbid', '/api/onbid', params);
    const updatedAt = await this.latestColumn('onbid_item', 'crawled_at');
    const fresh = freshness(updatedAt);
    const rows = Array.isArray(raw?.rows)
      ? raw.rows.map((row: any) => ({ ...this.pickOnbidRow(row), retrieved_at: updatedAt, updated_at: updatedAt, freshness_status: fresh }))
      : [];
    return this.contract({ status: raw?.status ?? 'ready', total: raw?.total ?? rows.length, page: raw?.page ?? 1, size: raw?.size ?? 20, rows }, 'onbid', updatedAt);
  }
  async getOnbid(key: string) {
    if (!/^[A-Za-z0-9-]{4,30}(?:::[A-Za-z0-9-]{1,30})?$/.test(key)) return this.contract({ status: 'invalid', reason: 'INVALID_ONBID_KEY' }, 'onbid', null);
    const raw = await this.edge('onbid', `/api/onbid/${encodeURIComponent(key)}`);
    if (raw?.status !== 'ready' || !raw.item) return this.contract({ status: raw?.status ?? 'missing' }, 'onbid', null);
    const item = raw.item;
    const itemFull = Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'raw'));
    const detail = raw.detail && typeof raw.detail === 'object'
      ? Object.fromEntries(Object.entries(raw.detail).filter(([key]) => key !== 'raw'))
      : null;
    const updatedAt = item.crawled_at ?? null;
    return this.contract({
      status: 'ready',
      item: { ...this.pickOnbidRow(item), retrieved_at: updatedAt, updated_at: updatedAt, freshness_status: freshness(updatedAt) },
      item_full: itemFull,
      detail,
      results: Array.isArray(raw.results) ? raw.results : [],
    }, 'onbid', updatedAt);
  }
  async parcelBasic(pnu: string) {
    if (!/^11[0-9]{17}$/.test(pnu)) return this.contract({ status: 'invalid', reason: 'INVALID_PNU' }, 'teojabi_public_records', null);
    const context = await this.rpc<any>('teojabi_parcel_context', { p_pnu: pnu });
    if (!context) return this.contract({ status: 'missing' }, 'teojabi_public_records', null);
    const district = await this.rpc<any>('teojabi_parcel_district', { p_pnu: pnu }).catch(() => null);
    return this.contract({
      status: context.status ?? 'ready',
      pnu,
      address: context.address ?? null,
      road: context.road ?? null,
      parcel: context.parcel ?? null,
      plans: context.plans ?? null,
      education: context.education ?? null,
      tourism: context.tourism ?? null,
      heritage: context.heritage ?? null,
      district_plan: district,
      baseline: context.baseline ?? null,
      feasibility: 'not-determined',
    }, 'teojabi_public_records', context.observedAt ?? null);
  }
  async parcelDetails(pnu: string) {
    if (!/^11[0-9]{17}$/.test(pnu)) return this.contract({ status: 'invalid', reason: 'INVALID_PNU' }, 'teojabi_public_records', null);
    const basic = await this.parcelBasic(pnu) as any;
    if (basic.status === 'invalid' || basic.status === 'missing') return basic;
    const addressRaw = await this.rpc<any>('teojabi_address', { p_pnu: pnu }).catch(() => null);
    const address = String(addressRaw || '').replace(/\s+/g, ' ').trim();
    const ref = parseRef(address, pnu);
    const registers = await this.rpc<any>('teojabi_registers', {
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
    const land = await this.rpc<any>('teojabi_land_record', {
      p_source_id: pnu,
      p_pnu: pnu,
      p_address: address,
    });
    return {
      ...basic,
      building: registers ?? null,
      land: land ?? null,
      registry: { status: 'external', url: 'https://www.iros.go.kr/' },
    };
  }
  async commercial(args: Record<string, any> = {}) {
    const gu = String(args.district ?? args.gu ?? '').trim();
    const lat = num(args.lat);
    const lng = num(args.lng);
    const radius = Math.max(100, Math.min(3000, int(args.radius, 500) ?? 500));
    if (!gu && (lat == null || lng == null)) {
      return this.contract({ status: 'invalid', reason: 'DISTRICT_OR_COORDS_REQUIRED' }, 'commercial_estimate', null);
    }
    const result = await this.rpc<any>('teojabi_commercial', { p_query: gu ? { gu } : { lat, lng, radius } });
    const updatedAt = await this.latestColumn('commercial_districts', 'updated_at');
    return this.contract({
      ...(result && typeof result === 'object' ? result : { status: 'missing' }),
      data_kind: 'commercial_area_estimate',
      source_detail: 'commercial_districts, commercial_sales, commercial_population',
    }, 'commercial_estimate', updatedAt);
  }
  private geometryCenter(geometry: any): { lat: number; lng: number } | null {
    const points: Array<[number, number]> = [];
    const walk = (value: any) => {
      if (!Array.isArray(value)) return;
      if (value.length >= 2 && typeof value[0] === 'number' && typeof value[1] === 'number') {
        points.push([value[0], value[1]]);
        return;
      }
      for (const item of value) walk(item);
    };
    walk(geometry?.coordinates);
    if (!points.length) return null;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [x, y] of points) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    return { lat: (minY + maxY) / 2, lng: (minX + maxX) / 2 };
  }
  async nearbyTransactions(args: Record<string, any> = {}) {
    const id = String(args.id ?? '').trim();
    const lat = num(args.lat);
    const lng = num(args.lng);
    let pnu = pnuValue(args.pnu);
    let listing: any = null;
    if (id) {
      if (!/^(?:(?:listing|naver|naver-land):\d{1,30}|auction:[A-Za-z0-9]{4,40}|onbid:[A-Za-z0-9:._-]{4,80})$/.test(id)) {
        return this.contract({ status: 'invalid', reason: 'INVALID_LISTING_ID' }, 'market_reference', null);
      }
      if (id.startsWith('listing:') || id.startsWith('naver:') || id.startsWith('naver-land:')) {
        const raw = await this.rpc<any>('teojabi_naver_listing', { p_num: id.split(':').slice(1).join(':') });
        if (raw?.status === 'ready') {
          listing = {
            id, pnu: pnuValue(raw.pnu), position: raw.position ?? (raw.lat && raw.lng ? { lat: Number(raw.lat), lng: Number(raw.lng) } : null),
            kind: raw.kind === 'land' ? 'land' : 'building',
          };
        }
      } else if (id.startsWith('auction:')) {
        const raw = await this.rpc<any>('teojabi_auction_item', { p_docid: id.slice(8) });
        if (raw) listing = { id, pnu: pnuValue(raw.pnu), position: raw.lat && raw.lng ? { lat: Number(raw.lat), lng: Number(raw.lng) } : null, kind: 'building' };
      } else if (id.startsWith('onbid:')) {
        const [cltr, pbct] = id.slice(6).split('::');
        if (cltr) {
          const q = pbct ? `onbid_item?cltr_mng_no=eq.${encodeURIComponent(cltr)}&pbct_cdtn_no=eq.${encodeURIComponent(pbct)}` : `onbid_item?cltr_mng_no=eq.${encodeURIComponent(cltr)}`;
          const res = await fetch(`${this.supabaseUrl}/rest/v1/${q}&limit=1`, { headers: this.authHeaders() });
          const rows = res.ok ? await res.json().catch(() => []) : [];
          const raw = Array.isArray(rows) ? rows[0] : null;
          if (raw) listing = { id, pnu: pnuValue(raw.pnu), position: raw.lat && raw.lng ? { lat: Number(raw.lat), lng: Number(raw.lng) } : null, kind: 'building' };
        }
      }
    } else if ((lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng)) || pnu) {
      let position: { lat: number; lng: number } | null =
        lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
      if (position && !pnu) {
        const near = await this.rpc<any>('teojabi_nearest_parcel', { p_lat: position.lat, p_lng: position.lng }).catch(() => null);
        if (near?.status === 'ready' && near.pnu && near.distanceM <= 150) pnu = near.pnu;
      }
      if (!position && pnu) {
        const parcel = await this.rpc<any>('teojabi_parcel', { p_pnu: pnu });
        position = this.geometryCenter(parcel?.geometry);
        if (!position) throw new Error('PNU 위치를 확인할 수 없습니다.');
      }
      listing = { id, pnu, position, kind: args.kind === 'land' ? 'land' : 'building' };
    }
    if (!listing || !listing.position) {
      return this.contract({ status: 'missing', cases: [] }, 'market_reference', null);
    }
    const raw = await this.rpc<any>('teojabi_nearby_transactions', { p_query: listing.position });
    if (!raw || raw.status !== 'ready') throw new Error('Nearby data unavailable');
    const updatedAt = await this.latestColumn('disco_raw', 'crawled_at');
    const rows = Array.isArray(raw.rows) ? raw.rows : [];
    const cases = rows.slice(0, 5).map((row: any) => ({
      id: row.id == null ? null : `transaction:${row.id}`,
      source: 'market_reference',
      pnu: row.pnu ?? null,
      deal_date: row.y ?? null,
      kind: String(row.t) === '1' ? 'land' : String(row.t) === '5' ? 'building' : null,
      price_won: num(row.p) == null ? null : Math.round(Number(row.p) * 10000),
      price_display: formatWon(num(row.p) == null ? null : Number(row.p) * 10000),
      area_m2: num(row.la),
      floor_area_m2: num(row.ea),
      address: row.addr ?? row.address ?? null,
      cancellation_status: 'unconfirmed',
      retrieved_at: updatedAt,
      updated_at: updatedAt,
      freshness_status: freshness(updatedAt),
      verification_required: true,
    }));
    return this.contract({
      status: 'ready',
      listing_id: listing.id || id || null,
      pnu: listing.pnu ?? null,
      radius_m: 1000,
      window_months: 36,
      cases,
    }, 'market_reference', updatedAt);
  }
  async saveToFavorites(userId: string, args: Record<string, any> = {}) {
    const rawIds = Array.isArray(args.listing_ids) ? args.listing_ids : [];
    const ids = [...new Set(rawIds.map((value: any) => String(value ?? '').trim()).filter(Boolean))];
    if (!ids.length) throw new Error('listing_ids is required');
    if (ids.length > 20) throw new Error('listing_ids can contain at most 20 items');

    const existingRes = await fetch(
      `${this.supabaseUrl}/rest/v1/discovery_item?user_id=eq.${encodeURIComponent(userId)}&kind=eq.favorite&select=item_key`,
      { headers: this.authHeaders() },
    );
    const existingRows = existingRes.ok ? await existingRes.json().catch(() => []) : [];
    const existingKeys = new Set((Array.isArray(existingRows) ? existingRows : []).map((row: any) => String(row.item_key)));

    const prepared: Array<{ internalKey: string; payload: any }> = [];
    for (const id of ids) {
      if (id.startsWith('listing:') || id.startsWith('naver:')) {
        const numText = id.split(':').slice(1).join(':');
        if (!/^\d{1,30}$/.test(numText)) throw new Error(`invalid listing id: ${id}`);
        const internalKey = `naver:${numText}`;
        const raw = await this.rpc<any>('teojabi_naver_listing', { p_num: numText });
        if (!raw || raw.status !== 'ready') throw new Error(`listing not found: ${id}`);
        prepared.push({
          internalKey,
          payload: validateItem('favorite', internalKey, {
            id: internalKey,
            address: raw.address ?? '',
            priceWon: num(raw.priceWon),
            areaM2: num(raw.areaM2),
            floorAreaM2: num(raw.floorAreaM2),
          }),
        });
      } else if (id.startsWith('rental:') || id.startsWith('naver-rent:')) {
        const numText = id.split(':').slice(1).join(':');
        if (!/^\d{1,30}$/.test(numText)) throw new Error(`invalid rental id: ${id}`);
        const internalKey = `rental:${numText}`;
        const query = `naver_rent?${encodeURIComponent('매물번호')}=eq.${numText}&select=${encodeURIComponent('시도,구,동,거래유형,보증금,월세,관리비,전용면적,연면적')}`;
        const res = await fetch(`${this.supabaseUrl}/rest/v1/${query}&limit=1`, { headers: this.authHeaders() });
        const rows = res.ok ? await res.json().catch(() => []) : [];
        const raw = Array.isArray(rows) ? rows[0] : null;
        if (!raw) throw new Error(`rental not found: ${id}`);
        prepared.push({
          internalKey,
          payload: validateItem('favorite', internalKey, {
            id: internalKey,
            address: [raw['시도'] || '서울특별시', raw['구'], raw['동']].filter(Boolean).join(' '),
            priceWon: num(raw['월세']) || num(raw['보증금']),
            areaM2: num(raw['전용면적']) || num(raw['연면적']),
            floorAreaM2: num(raw['연면적']),
            dealType: raw['거래유형'],
            depositWon: num(raw['보증금']),
            monthlyRentWon: num(raw['월세']),
            managementFeeWon: num(raw['관리비']),
          }),
        });
      } else if (id.startsWith('auction:')) {
        const docid = id.slice('auction:'.length);
        if (!/^[A-Za-z0-9_-]{4,40}$/.test(docid)) throw new Error(`invalid auction id: ${id}`);
        const raw = await this.rpc<any>('teojabi_auction_item', { p_docid: docid });
        if (!raw) throw new Error(`auction not found: ${id}`);
        prepared.push({
          internalKey: id,
          payload: validateItem('favorite', id, {
            id,
            address: raw.full_address ?? '',
            priceWon: num(raw.min_price),
            areaM2: num(raw.area_max),
            saleDate: raw.sale_date ?? undefined,
          }),
        });
      } else if (id.startsWith('onbid:')) {
        const rest = id.slice('onbid:'.length);
        const [cltr, pbct] = rest.split('::');
        if (!/^[A-Za-z0-9-]{4,30}$/.test(cltr || '') || (pbct && !/^[A-Za-z0-9-]{1,30}$/.test(pbct))) {
          throw new Error(`invalid onbid id: ${id}`);
        }
        const query = pbct
          ? `onbid_item?cltr_mng_no=eq.${encodeURIComponent(cltr)}&pbct_cdtn_no=eq.${encodeURIComponent(pbct)}`
          : `onbid_item?cltr_mng_no=eq.${encodeURIComponent(cltr)}`;
        const res = await fetch(`${this.supabaseUrl}/rest/v1/${query}&limit=1`, { headers: this.authHeaders() });
        const rows = res.ok ? await res.json().catch(() => []) : [];
        const raw = Array.isArray(rows) ? rows[0] : null;
        if (!raw) throw new Error(`onbid not found: ${id}`);
        prepared.push({
          internalKey: id,
          payload: validateItem('favorite', id, {
            id,
            address: raw.full_address ?? '',
            priceWon: num(raw.lowst_bid_prc),
            areaM2: num(raw.land_area_m2 ?? raw.building_area_m2),
            saleDate: raw.bid_end_dt ?? undefined,
          }),
        });
      } else {
        throw new Error(`unsupported listing id: ${id}`);
      }
    }

    if (existingKeys.size + prepared.filter((item) => !existingKeys.has(item.internalKey)).length > 100) {
      throw new Error('favorite limit is 100');
    }

    for (const item of prepared) {
      const response = await fetch(
        `${this.supabaseUrl}/rest/v1/discovery_item?on_conflict=user_id,kind,item_key`,
        {
          method: 'POST',
          headers: { ...this.authHeaders(), Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify({
            user_id: userId,
            kind: 'favorite',
            item_key: item.internalKey,
            payload: item.payload,
            updated_at: new Date().toISOString(),
          }),
        },
      );
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        throw new Error(`favorite save failed (${response.status}) ${text.slice(0, 120)}`);
      }
    }

    return {
      status: 'ready',
      saved_count: prepared.length,
      saved_ids: ids,
      message: '사이트의 내 보관함 > 찜한 매물에서 확인할 수 있습니다.',
      verification_required: true,
    };
  }
  private validateToolArgs(name: string, args: Record<string, any>) {
    const tool = this.tools().find((item: any) => item.name === name);
    if (!tool) throw new Error(`unknown tool: ${name}`);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object');
    const schema: any = tool.inputSchema || {};
    const props: Record<string, any> = schema.properties || {};
    for (const key of schema.required || []) {
      const value = args[key];
      if (value == null || value === '' || (Array.isArray(value) && value.length === 0)) {
        throw new Error(`missing required argument: ${key}`);
      }
    }
    for (const [key, value] of Object.entries(args)) {
      if (!(key in props)) throw new Error(`unknown argument: ${key}`);
      if (value == null) continue;
      const def: any = props[key];
      if (def.type === 'array' && !Array.isArray(value)) throw new Error(`invalid argument: ${key}`);
      if (def.type === 'string' && typeof value !== 'string') throw new Error(`invalid argument: ${key}`);
      if ((def.type === 'number' || def.type === 'integer') && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error(`invalid argument: ${key}`);
      }
      if (def.type === 'boolean' && typeof value !== 'boolean') throw new Error(`invalid argument: ${key}`);
      if (def.enum && !def.enum.includes(value)) throw new Error(`invalid argument: ${key}`);
    }
  }
  tools() {
    const tools = [
      {
        name: 'search_listings',
        description: '서울·경기도 상업용 매물을 조건으로 검색한다. 가입 후 무료. 주소·원 단위 가격과 서울 매물의 교육·문화재·관광 플래그를 포함한다.',
        inputSchema: {
          type: 'object',
          properties: {
            districts: { type: 'array', items: { type: 'string' }, description: '서울 자치구·경기도 시군구 목록(예: 강남구, 송파구, 수원시 팔달구)' },
            dong: { type: 'string', description: '법정동 이름 일부' },
            q: { type: 'string', description: '주소·동·용도·매물번호·PNU 검색어' },
            budget_won: { type: 'integer', description: '매매가 상한(원)' },
            kind: { type: 'string', enum: ['land', 'building'], description: '토지/건물 구분' },
            min_area_m2: { type: 'number', description: '최소 대지면적(㎡)' },
            max_area_m2: { type: 'number', description: '최대 대지면적(㎡)' },
            zones: { type: 'array', items: { type: 'string' }, description: '용도지역(예: 상업지역, 일반상업지역)' },
            min_road_width_m: { type: 'number', description: '최소 도로폭(m)' },
            exclude_education: { type: 'boolean', description: '교육보호구역 해당 매물 제외' },
            exclude_heritage: { type: 'boolean', description: '문화재보존구역 해당 매물 제외' },
            only_tourism: { type: 'boolean', description: '관광숙박특화구역 해당 매물만 조회' },
            only_tourist_special: { type: 'boolean', description: '법정 관광특구 해당 매물만 조회' },
            sort: { type: 'string', enum: ['price', 'area', 'recent'], description: '정렬(가격 낮은순·면적 큰순·최근)' },
            page: { type: 'integer', minimum: 1, default: 1, description: '페이지 번호' },
            size: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '페이지당 건수(최대 50)' },
            limit: { type: 'integer', minimum: 1, maximum: 50, description: 'size의 별칭(최대 50)' },
          },
        },
      },
      {
        name: 'search_rentals',
        description: '서울·경기도 상업용 건물 임대 매물(전세·월세)을 조건으로 검색한다. 가입 후 무료. 보증금·월세·관리비는 원(KRW) 단위이며 주소는 동 단위, 위치는 추정 좌표이다.',
        inputSchema: {
          type: 'object',
          properties: {
            districts: { type: 'array', items: { type: 'string' }, description: '서울 자치구·경기도 시군구 목록(예: 강남구, 마포구, 수원시 팔달구)' },
            dong: { type: 'string', description: '법정동 이름 일부' },
            q: { type: 'string', description: '주소·동·매물특징·매물번호 검색어' },
            deal_type: { type: 'string', enum: ['전세', '월세'], description: '거래 유형(전세/월세)' },
            min_deposit_won: { type: 'integer', description: '보증금 하한(원)' },
            max_deposit_won: { type: 'integer', description: '보증금 상한(원)' },
            min_monthly_rent_won: { type: 'integer', description: '월세 하한(원)' },
            max_monthly_rent_won: { type: 'integer', description: '월세 상한(원)' },
            min_area_m2: { type: 'number', description: '최소 면적(㎡, 전용면적 우선·없으면 연면적/대지면적)' },
            max_area_m2: { type: 'number', description: '최대 면적(㎡)' },
            sort: { type: 'string', enum: ['deposit', 'rent', 'area', 'recent'], description: '정렬(보증금 낮은순·월세 낮은순·면적 큰순·최근)' },
            page: { type: 'integer', minimum: 1, default: 1, description: '페이지 번호' },
            size: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '페이지당 건수(최대 50)' },
            limit: { type: 'integer', minimum: 1, maximum: 50, description: 'size의 별칭(최대 50)' },
          },
        },
      },
      {
        name: 'list_auctions',
        description: '법원경매 물건 목록을 조회한다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: {
            districts: { type: 'array', items: { type: 'string' }, description: '서울 자치구 목록' },
            usages: { type: 'array', items: { type: 'string' }, description: '용도 필터 목록' },
            zones: { type: 'array', items: { type: 'string' }, description: '용도지역 필터 목록' },
            kind: { type: 'string', enum: ['land', 'building'], description: '토지/건물 구분' },
            deal_type: { type: 'string', enum: ['whole', 'floor', 'unit', 'land'], description: '거래 구분' },
            sale_kind: { type: 'string', enum: ['whole', 'share', 'bundle'], description: '매각 구분' },
            min_price_won: { type: 'integer', description: '최저매각가 하한(원)' },
            max_price_won: { type: 'integer', description: '최저매각가 상한(원)' },
            max_bid_rate: { type: 'number', description: '최저가율 상한(%)' },
            min_fail_count: { type: 'integer', description: '최소 유찰 횟수' },
            max_fail_count: { type: 'integer', description: '최대 유찰 횟수' },
            min_area_m2: { type: 'number', description: '최소 면적(㎡)' },
            max_area_m2: { type: 'number', description: '최대 면적(㎡)' },
            sale_from: { type: 'string', description: '매각기일 시작일(YYYY-MM-DD)' },
            sale_to: { type: 'string', description: '매각기일 종료일(YYYY-MM-DD)' },
            q: { type: 'string', description: '주소·사건번호·용도 검색어' },
            sort: { type: 'string', enum: ['sale', 'price', 'price_desc', 'fail', 'area'], description: '정렬 기준' },
            page: { type: 'integer', minimum: 1, default: 1, description: '페이지 번호' },
            size: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '페이지당 건수(최대 50)' },
          },
        },
      },
      {
        name: 'get_auction',
        description: '법원경매 물건 상세(권리·비고·사진 일부·회차·주변 통계 요약)를 조회한다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: { docid: { type: 'string', description: '경매 물건 문서ID(list_auctions의 source_id 또는 id)' } },
          required: ['docid'],
        },
      },
      {
        name: 'list_onbid',
        description: '온비드 공매 물건 목록을 조회한다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: {
            districts: { type: 'array', items: { type: 'string' }, description: '서울 자치구 목록' },
            usages: { type: 'array', items: { type: 'string' }, description: '용도 필터 목록' },
            zones: { type: 'array', items: { type: 'string' }, description: '용도지역 필터 목록' },
            q: { type: 'string', description: '물건명·주소 검색어' },
            deal_type: { type: 'string', enum: ['whole', 'floor', 'unit', 'land'], description: '거래 구분' },
            min_price_won: { type: 'integer', description: '최저입찰가 하한(원)' },
            max_price_won: { type: 'integer', description: '최저입찰가 상한(원)' },
            min_area_m2: { type: 'number', description: '최소 면적(㎡)' },
            max_area_m2: { type: 'number', description: '최대 면적(㎡)' },
            sort: { type: 'string', enum: ['bid', 'price', 'price_desc', 'appraisal'], description: '정렬 기준' },
            page: { type: 'integer', minimum: 1, default: 1, description: '페이지 번호' },
            size: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '페이지당 건수(최대 50)' },
          },
        },
      },
      {
        name: 'get_onbid',
        description: '온비드 공매 물건 상세(임대차·등기·점유·감정·결과 이력 포함)를 조회한다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: { key: { type: 'string', description: '<물건관리번호> 또는 <물건관리번호>::<공매조건번호>' } },
          required: ['key'],
        },
      },
      {
        name: 'get_parcel_basic',
        description: 'PNU로 필지의 기본 현황을 조회한다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: { pnu: { type: 'string', description: '19자리 PNU' } },
          required: ['pnu'],
        },
      },
      {
        name: 'get_parcel_details',
        description: 'PNU로 필지의 공부·계획 상세(건축물대장·토지대장·지구단위계획)를 조회한다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: { pnu: { type: 'string', description: '19자리 PNU' } },
          required: ['pnu'],
        },
      },
      {
        name: 'get_nearby_transactions',
        description: '매물 ID·좌표·PNU 주변의 거래 참고 사례를 조회한다. 외부 수집 데이터 기반이며 취소 여부가 unconfirmed일 수 있다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'listing:<번호>, auction:<docid>, onbid:<key> 등' },
            lat: { type: 'number', description: '기준 위도' },
            lng: { type: 'number', description: '기준 경도' },
            pnu: { type: 'string', description: '19자리 PNU(좌표 없이 필지 중심으로 조회)' },
            kind: { type: 'string', enum: ['land', 'building'], description: '필지 종류' },
          },
        },
      },
      {
        name: 'get_commercial',
        description: '자치구 또는 좌표 반경의 상권 추정 데이터를 조회한다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: {
            district: { type: 'string', description: '서울 자치구' },
            lat: { type: 'number', description: '기준 위도' },
            lng: { type: 'number', description: '기준 경도' },
            radius: { type: 'integer', minimum: 100, maximum: 3000, default: 500, description: '반경(m)' },
          },
        },
      },
      {
        name: 'save_to_favorites',
        description: '검색·조회한 매매·임대 매물과 경매·공매를 로그인한 사용자의 사이트 "찜한 매물"에 저장한다. 가입 후 무료. listing_ids에는 앞 도구 응답의 id 값을 넣는다.',
        inputSchema: {
          type: 'object',
          properties: {
            listing_ids: { type: 'array', items: { type: 'string' }, description: '저장할 매물 ID 목록(최대 20개, 예: listing:123, rental:123, auction:docid, onbid:key)' },
          },
          required: ['listing_ids'],
        },
      },
    ];
    const titles: Record<string, string> = {
      search_listings: 'Search Commercial Sale Listings',
      search_rentals: 'Search Commercial Rentals',
      list_auctions: 'List Court Auctions',
      get_auction: 'Get Court Auction Detail',
      list_onbid: 'List Onbid Auctions',
      get_onbid: 'Get Onbid Auction Detail',
      get_parcel_basic: 'Get Parcel Basics',
      get_parcel_details: 'Get Parcel Records',
      get_nearby_transactions: 'Get Nearby Transactions',
      get_commercial: 'Get Commercial Area Data',
      save_to_favorites: 'Save to Favorites',
    };
    return tools.map((tool: any) => ({
      ...tool,
      title: titles[tool.name] || tool.name,
      annotations: {
        title: titles[tool.name] || tool.name,
        readOnlyHint: tool.name !== 'save_to_favorites',
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    }));
  }

  async callTool(name: string, args: Record<string, any>, userId?: string) {
    this.validateToolArgs(name, args);
    switch (name) {
      case 'search_listings': return this.searchListings(args);
      case 'search_rentals': return this.searchRentals(args);
      case 'list_auctions': return this.listAuctions(args);
      case 'get_auction': return this.getAuction(String(args.docid ?? ''));
      case 'list_onbid': return this.listOnbid(args);
      case 'get_onbid': return this.getOnbid(String(args.key ?? ''));
      case 'get_parcel_basic': return this.parcelBasic(String(args.pnu ?? ''));
      case 'get_parcel_details': return this.parcelDetails(String(args.pnu ?? ''));
      case 'get_nearby_transactions': return this.nearbyTransactions(args);
      case 'get_commercial': return this.commercial(args);
      case 'save_to_favorites':
        if (!userId) throw new Error('authentication required');
        return this.saveToFavorites(userId, args);
      default: throw new Error(`unknown tool: ${name}`);
    }
  }
  openApi() {
    return {
      openapi: '3.0.3',
      info: {
        title: 'Teojabi Agent API',
        version: '0.1.0',
        description: '서울·경기도 상업용 부동산 매물·임대·경매·공매·필지·주변 거래·상권 조회. 가입자 무료 베타. 모든 응답에 출처·수집시각·신선도·검증 필요 표시가 포함된다.',
      },
      servers: [{ url: 'https://api.teojabi.com/api/v1/agent' }],
      components: {
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      },
      security: [{ bearerAuth: [] }],
      paths: {
        '/api/search-listings': { get: { summary: '매물 검색(가입 후 무료)' } },
        '/api/rentals': { get: { summary: '임대 매물(전세·월세) 검색(가입 후 무료)' } },
        '/api/auctions': { get: { summary: '법원경매 목록' } },
        '/api/auctions/{docid}': { get: { summary: '법원경매 상세' } },
        '/api/onbid': { get: { summary: '온비드 공매 목록' } },
        '/api/onbid/{key}': { get: { summary: '온비드 공매 상세' } },
        '/api/parcel-basic/{pnu}': { get: { summary: '필지 기본 현황' } },
        '/api/parcel-details/{pnu}': { get: { summary: '필지 공부·계획 상세' } },
        '/api/nearby-transactions': { get: { summary: '주변 실거래 참고 사례' } },
        '/api/commercial': { get: { summary: '상권 추정 데이터' } },
        '/api/favorites': { post: { summary: '매물을 내 찜한 매물에 저장' } },
      },
      'x-mcp-endpoint': '/mcp',
      'x-disclaimer': DISCLAIMER,
    };
  }
}
