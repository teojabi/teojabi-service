import { apiFetch } from './api-client.mjs';

const DISTRICTS = ['종로구','중구','용산구','성동구','광진구','동대문구','중랑구','성북구','강북구','도봉구','노원구','은평구','서대문구','마포구','양천구','강서구','구로구','금천구','영등포구','동작구','관악구','서초구','강남구','송파구','강동구'];
const form = document.getElementById('rent-search');
const list = document.getElementById('rent-list');
const summary = document.getElementById('rent-summary');
const more = document.getElementById('rent-more');
const reset = document.getElementById('rent-reset');
const districtSelect = form?.querySelector('select[name="district"]');
let page = 1;
let controller = null;

for (const name of DISTRICTS) {
  const option = document.createElement('option');
  option.value = name;
  option.textContent = name;
  districtSelect?.appendChild(option);
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function formatWon(value, fallback = '-') {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const won = Math.round(n);
  if (won >= 100000000) {
    const eok = Math.floor(won / 100000000);
    const rest = won % 100000000;
    if (!rest) return `${eok}억원`;
    if (rest < 10000) return `${eok}억 ${rest.toLocaleString('ko-KR')}원`;
    return `${eok}억 ${Math.floor(rest / 10000).toLocaleString('ko-KR')}만원`;
  }
  if (won >= 10000) return `${Math.floor(won / 10000).toLocaleString('ko-KR')}만원`;
  return `${won.toLocaleString('ko-KR')}원`;
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function areaText(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? `${n.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}㎡` : '-';
}

function buildParams() {
  const data = new FormData(form);
  const params = new URLSearchParams();
  const district = String(data.get('district') || '').trim();
  const dealType = String(data.get('deal_type') || '').trim();
  const q = String(data.get('q') || '').trim();
  if (district) params.set('districts', district);
  if (dealType) params.set('deal_type', dealType);
  if (q) params.set('q', q);
  for (const [field, param] of [['max_deposit', 'max_deposit_won'], ['max_monthly', 'max_monthly_rent_won'], ['min_area', 'min_area_m2'], ['max_area', 'max_area_m2']]) {
    const raw = String(data.get(field) || '').trim();
    const number = Number(raw);
    if (raw && Number.isFinite(number) && number >= 0) {
      params.set(param, String(field.includes('deposit') || field.includes('monthly') ? Math.round(number * 10000) : number));
    }
  }
  params.set('sort', String(data.get('sort') || 'deposit'));
  params.set('page', String(page));
  params.set('size', '20');
  return params;
}

function renderRows(rows, append) {
  if (!append) list.innerHTML = '';
  if (!rows.length && !append) {
    list.innerHTML = '<div class="rent-empty">조건에 맞는 임대 매물이 없습니다. 조건을 조금 넓혀서 다시 찾아보세요.</div>';
    return;
  }
  list.insertAdjacentHTML('beforeend', rows.map((row) => {
    const deal = row.deal_type === '전세' ? '전세' : '월세';
    const deposit = formatWon(row.deposit_won, '없음');
    const monthly = formatWon(row.monthly_rent_won, '없음');
    const prices = deal === '월세'
      ? `<span class="rent-price-sub">보증금 <strong>${esc(deposit)}</strong></span><span class="rent-price-main">월세 ${esc(monthly)}</span>`
      : `<span class="rent-price-main">전세 ${esc(deposit)}</span>`;
    const fee = Number(row.management_fee_won) > 0 ? `관리비 ${esc(formatWon(row.management_fee_won))}` : '관리비 정보 없음';
    const areas = [
      row.exclusive_area_m2 != null ? `전용 ${areaText(row.exclusive_area_m2)}` : null,
      row.floor_area_m2 != null ? `연면적 ${areaText(row.floor_area_m2)}` : null,
      row.land_area_m2 != null ? `대지 ${areaText(row.land_area_m2)}` : null,
    ].filter(Boolean).join(' · ');
    return `<article class="rent-card">
      <div class="rent-card-top">
        <h2>${esc(row.address || [row.district, row.neighborhood].filter(Boolean).join(' '))}</h2>
        <span class="rent-badge ${deal === '월세' ? 'monthly' : ''}">${esc(deal)}</span>
      </div>
      <div class="rent-prices">${prices}</div>
      <dl class="rent-facts">
        <div><dt>관리비</dt><dd>${fee}</dd></div>
        <div><dt>면적</dt><dd>${esc(areas || '-')}</dd></div>
        <div><dt>층</dt><dd>${esc(row.floor_info || '-')}</dd></div>
      </dl>
      <p class="rent-desc">${esc(row.description || '등록된 매물 설명이 없습니다.')}</p>
      <div class="rent-meta"><span>매물번호 ${esc(row.source_id || '')}</span><span>수집 ${esc(formatDate(row.updated_at || row.retrieved_at))}</span></div>
    </article>`;
  }).join(''));
}

async function load({ append = false } = {}) {
  if (controller) controller.abort();
  controller = new AbortController();
  if (!append) {
    page = 1;
    summary.innerHTML = '<span>임대 매물을 불러오는 중이에요…</span>';
  }
  try {
    const response = await apiFetch(`/api/rentals?${buildParams()}`, { signal: controller.signal });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.status !== 'ready') throw new Error(data?.message || '임대 매물을 불러오지 못했습니다.');
    const rows = Array.isArray(data.rows) ? data.rows : [];
    renderRows(rows, append);
    const total = Number(data.total) || 0;
    summary.innerHTML = `<span><strong>${total.toLocaleString('ko-KR')}건</strong>의 임대 매물이 있어요 · ${esc(data.freshness_status === 'fresh' ? '최근 수집' : data.freshness_status === 'stale' ? '수집 후 72시간 경과' : '수집 시각 확인 필요')} · 기준 ${esc(formatDate(data.retrieved_at))}</span>`;
    more.hidden = !data.has_more;
    more.dataset.page = String(data.page || page);
  } catch (error) {
    if (error?.name === 'AbortError') return;
    summary.innerHTML = '<span>임대 매물을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.</span>';
    if (!append) list.innerHTML = '<div class="rent-empty">임대 매물을 불러오지 못했어요. 잠시 후 다시 시도해 주세요.</div>';
    more.hidden = true;
  }
}

form?.addEventListener('submit', (event) => { event.preventDefault(); load(); });
reset?.addEventListener('click', () => { form.reset(); load(); });
more?.addEventListener('click', () => { page += 1; load({ append: true }); });
load();
