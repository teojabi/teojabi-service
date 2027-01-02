import { ZONING_OPTIONS, AUCTION_USAGES, AUCTION_SOURCES, AUCTION_DEAL_TYPES, parseAreaRange, areaRangeLabel } from './search-options.mjs';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
export function criteriaFields(values={}) {
  const unit=values.areaUnit||'pyeong',zones=values.zones||[],auction=values.auction||{};
  const usages=auction.usages||[];
  return `<fieldset class="criteria-area"><legend>대지면적 <small>선택</small></legend><div class="area-range-inputs"><label><span>최소 대지면적</span><input name="minArea" inputmode="decimal" placeholder="제한 없음" value="${esc(values.minArea||'')}" autocomplete="off"></label><span class="range-separator" aria-hidden="true">~</span><label><span>최대 대지면적</span><input name="maxArea" inputmode="decimal" placeholder="제한 없음" value="${esc(values.maxArea||'')}" autocomplete="off"></label><label class="area-unit"><span>면적 단위</span><select name="areaUnit"><option value="pyeong" ${unit==='pyeong'?'selected':''}>평</option><option value="m2" ${unit==='m2'?'selected':''}>㎡</option></select></label></div><p class="criteria-help" data-area-help>${areaHelp(values)}</p></fieldset>
  <fieldset class="criteria-station"><legend>역에서 가까운 곳 <small>선택</small></legend><p class="criteria-help">가장 가까운 역까지 거리로 찾아요. 특정 역을 적으면 그 역 기준으로 찾아요.</p><div class="station-inputs"><label><span>거리</span><select name="maxDistanceM"><option value="">제한 없음</option>${[300,500,1000].map(m=>`<option value="${m}" ${Number(values.maxDistanceM)===m?'selected':''}>${m}m 이내</option>`).join('')}</select></label><label><span>특정 역 <small>선택</small></span><input name="stationName" type="text" maxlength="20" placeholder="예: 홍대입구 (비우면 가장 가까운 역)" value="${esc(values.stationName||'')}" autocomplete="off"></label></div></fieldset>
  <fieldset class="criteria-zones"><legend>용도지역 <small>선택 · 여러 개 선택 가능</small></legend><p class="criteria-help">선택하지 않으면 전체로 찾아요. 준주거는 주거, 준공업은 공업에 포함돼요.</p><div class="zone-choices">${ZONING_OPTIONS.map(zone=>`<label><input name="zone" type="checkbox" aria-label="${zone}" value="${zone}" ${zones.includes(zone)?'checked':''}><span>${zone}</span></label>`).join('')}</div><p class="criteria-help">선택한 지역 중 하나에 해당하면 표시해요. 필지 일부에 걸친 경우도 포함하며, 접하기만 하는 지역은 제외해요.</p></fieldset>
  <fieldset class="criteria-sort"><legend>정렬 <small>선택</small></legend><p class="criteria-help">결과를 어떤 기준으로 정렬할지 골라요.</p><div class="zone-choices auction-pill-choices">${[['','가격 낮은 순'],['ppp','평당가 낮은 순'],['area','면적 넓은 순']].map(([value,label])=>`<label><input name="sort" type="radio" value="${value}" ${(values.sort||'')===value?'checked':''}><span>${label}</span></label>`).join('')}</div></fieldset>
  <fieldset class="criteria-auction"><legend>경매·공매 물건 <small>선택</small></legend><p class="criteria-help">법원경매·공매 물건도 함께 찾아요. 아파트·자동차는 제외됩니다.</p><label class="auction-toggle"><input name="auction" type="checkbox" ${auction.enabled?'checked':''}><span>경매·공매 물건도 함께 보기</span></label><div class="auction-condition-body" ${auction.enabled?'':'hidden'}><div class="auction-row"><span class="auction-row-label">구분</span><div class="zone-choices auction-pill-choices">${AUCTION_SOURCES.map(([value,label])=>`<label><input name="auctionSource" type="radio" value="${value}" ${(auction.source||'both')===value?'checked':''}><span>${label}</span></label>`).join('')}</div></div><div class="auction-row"><span class="auction-row-label">용도 <small>선택하지 않으면 전체</small></span><div class="zone-choices auction-usage-choices">${AUCTION_USAGES.map(u=>`<label><input name="auctionUsage" type="checkbox" value="${esc(u)}" ${usages.includes(u)?'checked':''}><span>${esc(u)}</span></label>`).join('')}</div></div><div class="auction-price-row"><label><span>최저가 이하</span><input name="auctionMaxPrice" type="number" inputmode="decimal" min="0" step="0.1" placeholder="예: 10 (억)" value="${esc(auction.maxPriceEok||'')}" autocomplete="off"></label><label><span>최저가율 이하</span><input name="auctionMaxBidRate" type="number" inputmode="decimal" min="0" max="100" step="1" placeholder="예: 70 (%)" value="${esc(auction.maxBidRate??'')}" autocomplete="off"></label><label><span>유찰 횟수 이하</span><input name="auctionFailMax" type="number" inputmode="numeric" min="0" step="1" placeholder="예: 3 (회)" value="${esc(auction.failMax??'')}" autocomplete="off"></label></div></div></fieldset>`;
}
export function readCriteriaFields(root) {
  return {minArea:root.querySelector('[name="minArea"]').value.trim(),maxArea:root.querySelector('[name="maxArea"]').value.trim(),
    areaUnit:root.querySelector('[name="areaUnit"]').value,zones:[...root.querySelectorAll('[name="zone"]:checked')].map(e=>e.value),
    stationName:(root.querySelector('[name="stationName"]')?.value||'').trim(),
    maxDistanceM:(root.querySelector('[name="maxDistanceM"]')?.value||'').trim(),
    sort:root.querySelector('[name="sort"]:checked')?.value||'',
    auction:{enabled:Boolean(root.querySelector('[name="auction"]')?.checked),
      source:root.querySelector('[name="auctionSource"]:checked')?.value||'both',
      dealType:root.querySelector('[name="auctionDealType"]:checked')?.value||'',
      saleKind:root.querySelector('[name="auctionSaleKind"]:checked')?.value||'',
      failMax:root.querySelector('[name="auctionFailMax"]')?.value.trim()||'',
      usages:[...root.querySelectorAll('[name="auctionUsage"]:checked')].map(e=>e.value),
      maxPriceEok:root.querySelector('[name="auctionMaxPrice"]')?.value.trim()||'',
      maxBidRate:root.querySelector('[name="auctionMaxBidRate"]')?.value.trim()||''}};
}
export function areaHelp(values) {
  const range=parseAreaRange(values.minArea,values.maxArea,values.areaUnit||'pyeong');
  if(!range.ok)return range.message;
  const converted=values.areaUnit==='pyeong'&&(range.minAreaM2!=null||range.maxAreaM2!=null)?`약 ${areaRangeLabel(range.minAreaM2,range.maxAreaM2)} · `:'';
  return `${converted}매물 기재 대지면적 기준 · 1평 ≈ 3.3058㎡`;
}
export function rentCriteriaFields(values={}) {
  const unit=values.areaUnit||'pyeong';
  return `<fieldset class="criteria-area"><legend>전용면적 <small>선택</small></legend><div class="area-range-inputs"><label><span>최소 전용면적</span><input name="minArea" inputmode="decimal" placeholder="제한 없음" value="${esc(values.minArea||'')}" autocomplete="off"></label><span class="range-separator" aria-hidden="true">~</span><label><span>최대 전용면적</span><input name="maxArea" inputmode="decimal" placeholder="제한 없음" value="${esc(values.maxArea||'')}" autocomplete="off"></label><label class="area-unit"><span>면적 단위</span><select name="areaUnit"><option value="pyeong" ${unit==='pyeong'?'selected':''}>평</option><option value="m2" ${unit==='m2'?'selected':''}>㎡</option></select></label></div><p class="criteria-help" data-area-help>${rentAreaHelp(values)}</p></fieldset>
  <fieldset class="criteria-rent"><legend>임대 조건 <small>선택</small></legend><div class="rent-criteria-grid"><label><span>거래 유형</span><select name="dealType"><option value="전세" ${values.dealType==='전세'?'selected':''}>전세</option><option value="월세" ${values.dealType==='월세'?'selected':''}>월세</option><option value="" ${!values.dealType?'selected':''}>전체</option></select></label><label><span>최대 보증금</span><div class="amount-wrap"><input name="maxDeposit" inputmode="numeric" placeholder="제한 없음" value="${esc(values.maxDeposit??'')}" autocomplete="off"><span>만원</span></div></label><label><span>최대 월세</span><div class="amount-wrap"><input name="maxMonthly" inputmode="numeric" placeholder="제한 없음" value="${esc(values.maxMonthly??'')}" autocomplete="off"><span>만원</span></div></label></div><p class="criteria-help">보증금·월세는 만원 단위로 입력해요. 비워두면 제한 없음.</p></fieldset>
  <fieldset class="criteria-sort"><legend>정렬 <small>선택</small></legend><div class="zone-choices auction-pill-choices">${[['deposit','보증금 낮은 순'],['rent','월세 낮은 순'],['area','면적 넓은 순'],['recent','최근 수집 순']].map(([value,label])=>`<label><input name="rentSort" type="radio" value="${value}" ${(values.rentSort||'deposit')===value?'checked':''}><span>${label}</span></label>`).join('')}</div></fieldset>
  <label class="input-label" for="rent-query">검색어 <small>동·매물 특징·매물번호</small></label><div class="amount-wrap"><input id="rent-query" name="rentQuery" type="search" maxlength="80" placeholder="예: 성수동 사무실" value="${esc(values.rentQuery||'')}" autocomplete="off"></div>`;
}
export function readRentCriteriaFields(root) {
  return {minArea:root.querySelector('[name="minArea"]').value.trim(),maxArea:root.querySelector('[name="maxArea"]').value.trim(),
    areaUnit:root.querySelector('[name="areaUnit"]').value,
    dealType:root.querySelector('[name="dealType"]')?.value||'',
    maxDeposit:(root.querySelector('[name="maxDeposit"]')?.value||'').trim(),
    maxMonthly:(root.querySelector('[name="maxMonthly"]')?.value||'').trim(),
    rentSort:root.querySelector('[name="rentSort"]:checked')?.value||'deposit',
    rentQuery:(root.querySelector('[name="rentQuery"]')?.value||'').trim()};
}
export function rentAreaHelp(values) {
  const range=parseAreaRange(values.minArea,values.maxArea,values.areaUnit||'pyeong');
  if(!range.ok)return range.message;
  const converted=values.areaUnit==='pyeong'&&(range.minAreaM2!=null||range.maxAreaM2!=null)?`약 ${areaRangeLabel(range.minAreaM2,range.maxAreaM2)} · `:'';
  return `${converted}전용면적 우선, 없으면 연면적·대지면적 기준 · 1평 ≈ 3.3058㎡`;
}
