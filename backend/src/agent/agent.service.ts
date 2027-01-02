import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';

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
    const size = Math.max(1, Math.min(50, int(args.size, 20) ?? 20));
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
  async getAuction(docid: string) {
    if (!/^[A-Za-z0-9_-]{4,40}$/.test(docid)) return this.contract({ status: 'invalid', reason: 'INVALID_DOCID' }, 'court_auction', null);
    const raw = await this.edge('auction', `/api/auctions/${encodeURIComponent(docid)}`);
    if (raw?.status !== 'ready' || !raw.item) return this.contract({ status: raw?.status ?? 'missing' }, 'court_auction', null);
    const item = raw.item;
    const itemFull = Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'raw'));
    const detail = raw.detail && typeof raw.detail === 'object'
      ? Object.fromEntries(Object.entries(raw.detail).filter(([key]) => !['raw', 'raw_file'].includes(key)))
      : null;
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
  async nearbyTransactions(args: Record<string, any> = {}) {
    const id = String(args.id ?? '').trim();
    const lat = num(args.lat);
    const lng = num(args.lng);
    let listing: any = null;
    if (id) {
      if (!/^(?:(?:listing|naver|naver-land):\d{1,30}|premium:[a-f0-9-]{36}|auction:[A-Za-z0-9]{4,40}|onbid:[A-Za-z0-9:._-]{4,80})$/.test(id)) {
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
    } else if (lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng)) {
      let pnu = pnuValue(args.pnu);
      if (!pnu) {
        const near = await this.rpc<any>('teojabi_nearest_parcel', { p_lat: lat, p_lng: lng }).catch(() => null);
        if (near?.status === 'ready' && near.pnu && near.distanceM <= 150) pnu = near.pnu;
      }
      listing = { id, pnu, position: { lat, lng }, kind: args.kind === 'land' ? 'land' : 'building' };
    }
    if (!listing || !listing.position) return this.contract({ status: 'missing', cases: [] }, 'market_reference', null);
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
  tools() {
    return [
      {
        name: 'search_listings',
        description: '서울 상업용 매물을 조건으로 검색한다. 가입 후 무료. 주소·PNU·원 단위 가격 포함.',
        inputSchema: {
          type: 'object',
          properties: {
            districts: { type: 'array', items: { type: 'string' } },
            dong: { type: 'string' },
            q: { type: 'string' },
            budget_won: { type: 'integer' },
            kind: { type: 'string', enum: ['land', 'building'] },
            min_area_m2: { type: 'number' },
            max_area_m2: { type: 'number' },
            zones: { type: 'array', items: { type: 'string' } },
            min_road_width_m: { type: 'number' },
            sort: { type: 'string', enum: ['price', 'area', 'recent'], default: 'price' },
            page: { type: 'integer', minimum: 1, default: 1 },
            size: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          },
        },
      },
      {
        name: 'list_auctions',
        description: '법원경매 물건 목록을 조회한다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: {
            districts: { type: 'array', items: { type: 'string' } },
            usages: { type: 'array', items: { type: 'string' } },
            zones: { type: 'array', items: { type: 'string' } },
            kind: { type: 'string', enum: ['land', 'building'] },
            deal_type: { type: 'string', enum: ['whole', 'floor', 'unit', 'land'] },
            sale_kind: { type: 'string', enum: ['whole', 'share', 'bundle'] },
            min_price_won: { type: 'integer' },
            max_price_won: { type: 'integer' },
            max_bid_rate: { type: 'number' },
            min_fail_count: { type: 'integer' },
            max_fail_count: { type: 'integer' },
            min_area_m2: { type: 'number' },
            max_area_m2: { type: 'number' },
            sale_from: { type: 'string' },
            sale_to: { type: 'string' },
            q: { type: 'string' },
            sort: { type: 'string', enum: ['sale', 'price', 'price_desc', 'fail', 'area'] },
            page: { type: 'integer', minimum: 1, default: 1 },
            size: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          },
        },
      },
      {
        name: 'get_auction',
        description: '법원경매 물건 상세(권리·비고·사진·회차·주변 통계 포함)를 조회한다. 가입 후 무료.',
        inputSchema: { type: 'object', properties: { docid: { type: 'string' } }, required: ['docid'] },
      },
      {
        name: 'list_onbid',
        description: '온비드 공매 물건 목록을 조회한다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: {
            districts: { type: 'array', items: { type: 'string' } },
            usages: { type: 'array', items: { type: 'string' } },
            zones: { type: 'array', items: { type: 'string' } },
            q: { type: 'string' },
            deal_type: { type: 'string', enum: ['whole', 'floor', 'unit', 'land'] },
            min_price_won: { type: 'integer' },
            max_price_won: { type: 'integer' },
            min_area_m2: { type: 'number' },
            max_area_m2: { type: 'number' },
            sort: { type: 'string', enum: ['bid', 'price', 'price_desc', 'appraisal'] },
            page: { type: 'integer', minimum: 1, default: 1 },
            size: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
          },
        },
      },
      {
        name: 'get_onbid',
        description: '온비드 공매 물건 상세(임대차·등기·점유·감정·결과 이력 포함)를 조회한다. 가입 후 무료.',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
      },
      {
        name: 'get_parcel_basic',
        description: 'PNU로 필지의 기본 현황을 조회한다. 가입 후 무료.',
        inputSchema: { type: 'object', properties: { pnu: { type: 'string' } }, required: ['pnu'] },
      },
      {
        name: 'get_parcel_details',
        description: 'PNU로 필지의 공부·계획 상세(건축물대장·토지대장·지구단위계획)를 조회한다. 가입 후 무료.',
        inputSchema: { type: 'object', properties: { pnu: { type: 'string' } }, required: ['pnu'] },
      },
      {
        name: 'get_nearby_transactions',
        description: '매물·좌표 주변 거래 참고 사례를 조회한다. 외부 수집 데이터 기반이며 취소 여부가 unconfirmed일 수 있다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            lat: { type: 'number' },
            lng: { type: 'number' },
            pnu: { type: 'string' },
            kind: { type: 'string', enum: ['land', 'building'] },
          },
        },
      },
      {
        name: 'get_commercial',
        description: '자치구 또는 좌표 반경의 상권 추정 데이터를 조회한다. 가입 후 무료.',
        inputSchema: {
          type: 'object',
          properties: {
            district: { type: 'string' },
            lat: { type: 'number' },
            lng: { type: 'number' },
            radius: { type: 'integer', minimum: 100, maximum: 3000, default: 500 },
          },
        },
      },
    ];
  }
  async callTool(name: string, args: Record<string, any>) {
    switch (name) {
      case 'search_listings': return this.searchListings(args);
      case 'list_auctions': return this.listAuctions(args);
      case 'get_auction': return this.getAuction(String(args.docid ?? ''));
      case 'list_onbid': return this.listOnbid(args);
      case 'get_onbid': return this.getOnbid(String(args.key ?? ''));
      case 'get_parcel_basic': return this.parcelBasic(String(args.pnu ?? ''));
      case 'get_parcel_details': return this.parcelDetails(String(args.pnu ?? ''));
      case 'get_nearby_transactions': return this.nearbyTransactions(args);
      case 'get_commercial': return this.commercial(args);
      default: throw new Error(`unknown tool: ${name}`);
    }
  }
  openApi() {
    return {
      openapi: '3.0.3',
      info: {
        title: 'Teojabi Agent API',
        version: '0.1.0',
        description: '서울 상업용 부동산·경매·공매·필지·주변 거래·상권 조회. 가입자 무료 베타. 모든 응답에 출처·수집시각·신선도·검증 필요 표시가 포함된다.',
      },
      servers: [{ url: 'https://api.teojabi.com/api/v1/agent' }],
      components: {
        securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      },
      security: [{ bearerAuth: [] }],
      paths: {
        '/api/search-listings': { get: { summary: '매물 검색(가입 후 무료)' } },
        '/api/auctions': { get: { summary: '법원경매 목록' } },
        '/api/auctions/{docid}': { get: { summary: '법원경매 상세' } },
        '/api/onbid': { get: { summary: '온비드 공매 목록' } },
        '/api/onbid/{key}': { get: { summary: '온비드 공매 상세' } },
        '/api/parcel-basic/{pnu}': { get: { summary: '필지 기본 현황' } },
        '/api/parcel-details/{pnu}': { get: { summary: '필지 공부·계획 상세' } },
        '/api/nearby-transactions': { get: { summary: '주변 실거래 참고 사례' } },
        '/api/commercial': { get: { summary: '상권 추정 데이터' } },
      },
      'x-mcp-endpoint': '/mcp',
      'x-disclaimer': DISCLAIMER,
    };
  }
}
