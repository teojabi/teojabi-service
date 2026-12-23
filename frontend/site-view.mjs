import { apiFetch } from './api-client.mjs';
import { saveNamed } from './member.mjs';
import { openReviewExport } from './site-export.mjs';
import { loadNaverMaps, openStreetView } from './map-controller.mjs';
import { validateSiteInputs,constructionEstimate } from './site-inputs.mjs';
import { selectedLedgerArea } from './land-policy.mjs';
import { selectionKey, syncSiteRatios, selectedSiteLimits, siteLimitSourceLabel, renderSiteContext } from './site-context.mjs?v=20261223-3d-limits-1';
import { renderBuildingRecords } from './building-records.mjs';
import { renderLandRecord } from './land-records.mjs';
import { fetchArchitects, architectCardMarkup, architectLinks, initArchitectGalleries } from './architect.mjs';
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

export function mountSiteReview(root,{draft,onBack}) {
  const abort=new AbortController(),selected=new Map(draft.selected.map(f=>[f.id,f])),cache=new Map();
  let disposed=false,restoring=false,version=0,n,map,observer,features=[...selected.values()],architects=[],architectQuery='',galleryTimers,cadastralVisible=false,cadastralLayer=null;const listeners=[];
  const $=s=>root.querySelector(s);
  const featureCentroid=f=>{try{const rings=f.geometry.type==='MultiPolygon'?f.geometry.coordinates.flat():f.geometry.coordinates;let x=0,y=0,c=0;for(const ring of rings)for(const [lng,lat] of ring){x+=lng;y+=lat;c+=1;}return c?{lat:y/c,lng:x/c}:null;}catch{return null;}};
  draft.areaUnit??='m2';draft.unitCost??='1000';
  const contexts=new Map(),pending=new Map(),documentCache=new Map();let contextVersion=0,lastSelection=null;
  root.innerHTML=`<section class="site-review"><button class="back" data-site="back">← ${draft.listingId?'매물 상세로 돌아가기':'처음으로'}</button><header class="site-heading"><span class="eyebrow">BUILDING & LAND</span><h1>이 땅에 무엇을 얼마나 지을 수 있을까요?</h1><p>지도에서 땅을 눌러 선택하고, 검토 조건을 입력해 보세요.</p></header><div class="site-layout"><section class="site-picker"><h2><span>01</span> 검토할 필지 선택</h2><form id="site-search"><label for="site-address">선택한 주소 · 직접 검색도 가능해요</label><div><input id="site-address" value="${esc(draft.address)}" placeholder="예: 서울특별시 금천구 시흥동 999-45" maxlength="150" autocomplete="off"><button class="outline" type="submit">필지 찾기</button></div></form><div class="site-map-wrap"><div class="site-map" role="region" aria-label="검토 필지 선택 지도"></div><button class="outline" data-site="nearby" disabled>필지 선택</button><button class="outline site-cadastral-button" data-site="cadastral" type="button" disabled aria-pressed="false">지적도</button><button class="outline site-street-button" data-site="street" type="button" disabled>거리뷰</button></div><p class="site-map-status" role="status">지도를 불러오고 있어요.</p><p class="site-search-status" role="status"></p><div class="site-parcel-list" aria-label="검색한 필지"></div><p class="site-selection-count" aria-live="polite"></p><p class="case-note">지도 경계나 목록에서 필지를 선택·해제하세요. 여러 필지를 함께 선택할 수 있어요.</p></section><section class="site-input-card"><h2><span>02</span> 검토 조건 입력</h2><div class="site-ledger-summary" aria-live="polite"></div><form id="site-inputs" novalidate><div class="site-input-grid">${[['landArea','대지면적','㎡',draft.fields.landArea],['far','용적률','%',draft.fields.far],['bcr','건폐율','%',draft.fields.bcr],['height','높이','m',draft.fields.height],['unitCost','평당 공사비','만원',draft.unitCost]].map(([key,label,unit,value])=>`<label for="site-${key}">${label}${['landArea','unitCost'].includes(key)?'':' <small>선택</small>'}<div><input id="site-${key}" name="${key}" value="${esc(value)}" type="text" inputmode="decimal" autocomplete="off" placeholder="직접 입력"><span>${unit}</span></div></label>`).join('')}</div><p class="site-area-source">${esc(draft.areaSource)} · 선택한 전체 대지의 면적인지 확인해 주세요.</p><label class="site-memo-label" for="site-memo">계획하는 용도·메모 <small>선택</small></label><textarea id="site-memo" rows="3" maxlength="1000" placeholder="예: 1층 카페, 상층부 사무실">${esc(draft.memo||'')}</textarea><p class="case-note">확인한 기준이나 검토할 가정값을 입력해 주세요. 입력값은 공식 허용치로 확정되지 않아요.</p><p class="site-input-error" role="alert"></p><button class="primary" type="submit">입력한 조건 확인</button><p class="case-note">입력한 검토는 계정에 저장하거나 파일로 내려받을 수 있어요.</p></form><div class="site-input-summary" hidden aria-live="polite"></div></section></div></section>`;
  // 데스크톱 2단: 왼쪽(01 필지 선택 → 03 확인할 사항), 오른쪽(02 조건 입력 → 입점 건축사).
  // 각 단을 독립 열로 묶어 한쪽이 커져도 다른 쪽 카드가 함께 늘어나지 않게 한다.
  (()=>{const layout=$('.site-layout'),picker=$('.site-picker'),input=$('.site-input-card');if(!layout||!picker||!input)return;const primary=document.createElement('div');primary.className='site-col site-col-primary';const aside=document.createElement('div');aside.className='site-col site-col-aside';layout.insertBefore(primary,picker);primary.append(picker);layout.append(aside);aside.append(input);})();
  const clearSummary=()=>{$('.site-input-summary').hidden=true;$('.site-input-error').textContent='';};
try{
  if(!document.getElementById('tj3d-style')){var st=document.createElement('style');st.id='tj3d-style';st.textContent='.site-layout{display:block!important;max-width:none!important}.site-col-primary{display:flex!important;flex-direction:row!important;gap:16px;align-items:flex-start;width:100%!important;max-width:none!important}.site-picker{order:1!important;flex:1 1 auto!important;min-width:0!important;width:auto!important;max-width:none!important}.site-map-wrap{width:100%!important}.tj-right{order:2!important;flex:0 0 27%!important;display:flex!important;flex-direction:column!important;gap:16px;min-width:0!important}.site-input-card{flex:none!important;min-width:0!important;max-width:none!important;width:auto!important;overflow:visible!important;position:static!important}.tj-right>.site-input-card,.tj-right>.site-architect-card{position:static!important}.site-context-card{max-width:none!important;width:auto!important}.site-col-aside{display:block!important;width:100%!important;max-width:none!important}.site-map{height:62vh!important;min-height:420px}.site-unit-controls{display:none!important}#site-inputs button[type=submit]{display:none!important}.tj-2d3d{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 8px;position:relative;z-index:70}.tj-2d3d button{padding:7px 14px;border:1px solid var(--line);background:var(--card);border-radius:8px;font:600 13px "Pretendard","Noto Sans KR","Malgun Gothic",sans-serif;color:var(--muted);cursor:pointer}.tj-2d3d button:not(.active):hover{border-color:var(--primary);background:var(--selected);color:var(--primary)}.tj-2d3d button.active{background:var(--primary);border-color:var(--primary);color:var(--on-primary)}.tj-ctrl{border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:10px;background:var(--card-hover)}.tj-ctrl h3{font-size:12px;color:var(--primary);margin:0 0 8px}.tj-ctl-row{margin-bottom:8px}.tj-ctl-row label{display:flex;justify-content:space-between;font-size:12px;font-weight:700;margin-bottom:4px}.tj-ctl-row input[type=range]{width:100%;accent-color:var(--primary)}.tj-metrics{font-size:12px;color:var(--text);line-height:1.6;background:var(--selected);border-radius:8px;padding:8px 10px}.tj-warn{color:var(--danger);background:color-mix(in srgb,var(--danger) 10%,var(--card));border:1px solid color-mix(in srgb,var(--danger) 32%,var(--card));border-radius:8px;padding:7px 9px;font-size:12px;margin-top:6px}.site-ledger-summary{display:none!important}.site-input-grid,.site-ratio-source,.site-ratio-reset,.site-memo-label,#site-memo,.site-area-source,.site-input-summary{display:none!important}.tj-mass{background:var(--selected);color:var(--primary);border-radius:8px;padding:8px 10px;font-size:12.5px;margin-bottom:6px}.tj-mass b{font-size:14px}.tj-hint2{font-size:11px;color:var(--muted);margin-bottom:6px}.tj-farline{font-size:12px;color:var(--text);margin-bottom:8px}.tj-kv{display:flex;justify-content:space-between;border-top:1px solid var(--line);padding:5px 0;font-size:12.5px}.tj-kv span{color:var(--muted)}.tj-swap{display:flex;flex-direction:column;gap:8px;width:100%}.tj-swap-tabs{display:flex;gap:6px}.tj-swap-tabs button{flex:1;padding:10px 10px;border:1px solid var(--line);background:var(--card);border-radius:8px;font:700 15px "Pretendard","Noto Sans KR","Malgun Gothic",sans-serif;color:var(--muted);cursor:pointer}.tj-swap-tabs button:not(.active):hover{border-color:var(--primary);background:var(--selected);color:var(--primary)}.tj-swap-tabs button.active{background:var(--primary);border-color:var(--primary);color:var(--on-primary)}.tj-swap-body{position:relative}.tj-swap-body>.site-input-card{margin-top:0!important}.tj-swap-body>.site-context-card{margin-top:0!important}.tj-swap-body>.site-architect-card{margin-top:0!important}.tj-swap-body .site-document-actions{grid-template-columns:1fr!important}.tj-swap-body .site-context-list{grid-template-columns:1fr!important}.tj-map-max-btn{position:absolute;top:8px;right:8px;z-index:60;padding:6px 12px;border:1px solid var(--line);background:var(--card);border-radius:8px;font:600 12px "Pretendard","Noto Sans KR","Malgun Gothic",sans-serif;color:var(--text);cursor:pointer}.tj-map-max-btn:hover{border-color:var(--primary);background:var(--selected);color:var(--primary)}.site-map-wrap.tj-map-max{position:fixed!important;inset:0!important;z-index:9999!important;width:100vw!important;height:100vh!important;margin:0!important;border-radius:0!important;background:var(--card)!important;padding:8px;box-sizing:border-box}.site-map-wrap.tj-map-max .site-map{height:100%!important;min-height:0!important}.site-map-wrap.tj-map-max .tj-map-max-btn{top:14px;right:14px}.tj-line-panel{position:absolute;left:8px;top:8px;z-index:60;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px;box-shadow:0 6px 18px var(--shadow);font:600 12px "Pretendard","Noto Sans KR","Malgun Gothic",sans-serif;color:var(--text);min-width:210px}.tj-line-panel label{display:flex;justify-content:space-between;gap:10px;margin:0 0 6px}.tj-line-panel input[type=range]{width:100%;accent-color:var(--primary)}.site-map-wrap>[data-site="nearby"],.site-map-wrap>.site-cadastral-button{display:none!important}.tj-lp-title{font-weight:700;margin-bottom:8px;color:var(--primary)}.tj-line-panel .tj-ctl-row:last-of-type{margin-bottom:0}@media (max-width:900px) and (orientation: portrait){.site-col-primary{flex-direction:column!important;gap:12px}.site-picker{order:1!important;flex:1 1 auto!important;width:100%!important;max-width:none!important}.tj-right{order:2!important;flex:1 1 auto!important;width:100%!important;max-width:none!important;flex-direction:column!important}.site-map{height:52vh!important;min-height:300px}}@media (max-width:1000px) and (orientation: landscape){.tj-right{flex:0 0 34%!important}.site-map{height:56vh!important}}';document.head.appendChild(st);}
  const wrap3d=$('.site-map-wrap');
  const ringOf=f=>{try{const g=f.geometry;const rings=g.type==='MultiPolygon'?g.coordinates.map(p=>p[0]):[g.coordinates[0]];let best=null,ba=0;for(const r of rings){let a=0;for(let i=0;i<r.length;i++){const x1=r[i][0],y1=r[i][1],x2=r[(i+1)%r.length][0],y2=r[(i+1)%r.length][1];a+=x1*y2-x2*y1;}a=Math.abs(a);if(a>ba){ba=a;best=r;}}return best;}catch(e){return null;}};
  if(wrap3d&&!$('.tj-2d3d')){
    const bar=document.createElement('div');bar.className='tj-2d3d';
    const b2=document.createElement('button');b2.type='button';b2.textContent='2D';b2.className='active';
    const b3=document.createElement('button');b3.type='button';b3.textContent='3D';
    bar.appendChild(b2);bar.appendChild(b3);const b4=document.createElement('button');b4.type='button';b4.textContent='건물 숨기기';b4.title='기존 3D 건물 표시/숨김';bar.appendChild(b4);b4.style.display='none';const pk=$('.site-picker');if(pk){pk.insertBefore(bar,wrap3d);}else{wrap3d.insertBefore(bar,wrap3d.firstChild);}
    setTimeout(function(){try{var primary=$('.site-col-primary'),aside=$('.site-col-aside'),inputCard=$('.site-input-card'),arch=$('.site-architect-card'),ctx=$('.site-context-card'),picker=$('.site-picker');var right=primary?primary.querySelector('.tj-right'):null;if(primary&&!right){right=document.createElement('div');right.className='tj-right';if(picker&&picker.nextSibling)primary.insertBefore(right,picker.nextSibling);else primary.appendChild(right);}var swap=right?right.querySelector('.tj-swap'):null;if(right&&!swap){swap=document.createElement('div');swap.className='tj-swap';swap.innerHTML='<div class="tj-swap-tabs"><button type="button" data-tab="cond" class="active">검토 조건</button><button type="button" data-tab="law">법률 검토</button><button type="button" data-tab="arch">건축사</button></div><div class="tj-swap-body"></div>';right.insertBefore(swap,right.firstChild);}var swapBody=swap?swap.querySelector('.tj-swap-body'):null;if(swapBody&&inputCard)swapBody.appendChild(inputCard);if(swapBody&&ctx)swapBody.appendChild(ctx);if(swapBody&&arch)swapBody.appendChild(arch);if(ctx){var ch2=ctx.querySelector('h2');if(ch2)ch2.innerHTML='<span>03</span> 법률 검토';ctx.setAttribute('aria-label','법률 검토');}if(arch){var ah=arch.querySelector('h2');if(ah)ah.innerHTML='<span>04</span> 건축사';arch.setAttribute('aria-label','건축사');var sci=arch.querySelector('.site-architect-search');if(sci)sci.remove();}if(swap&&!swap.__wired){swap.__wired=true;swap.addEventListener('click',function(e){var t=e.target;var tab=t&&t.getAttribute?t.getAttribute('data-tab'):null;if(!tab)return;[].forEach.call(swap.querySelectorAll('.tj-swap-tabs button'),function(b){b.classList.toggle('active',b.getAttribute('data-tab')===tab);});var cd=swap.querySelector('.site-input-card'),lw=swap.querySelector('.site-context-card'),ar=swap.querySelector('.site-architect-card');if(cd)cd.style.display=(tab==='cond')?'':'none';if(lw)lw.style.display=(tab==='law')?'':'none';if(ar)ar.style.display=(tab==='arch')?'':'none';if(right)right.style.flexBasis=(tab==='law')?'48%':(tab==='arch'?'34%':'27%');});var cd0=swap.querySelector('.site-input-card'),lw0=swap.querySelector('.site-context-card'),ar0=swap.querySelector('.site-architect-card');if(cd0)cd0.style.display='';if(lw0)lw0.style.display='none';if(ar0)ar0.style.display='none';if(right)right.style.flexBasis='27%';}var pk2=$('.site-picker'),w2=$('.site-map-wrap'),bel=document.querySelector('.tj-2d3d');if(pk2&&w2){pk2.insertBefore(w2,pk2.firstChild);}if(pk2&&bel){pk2.insertBefore(bel,w2);}}catch(e){};setTimeout(function(){try{if(typeof map!=='undefined'&&map&&map.refresh)map.refresh();}catch(e){};try{window.dispatchEvent(new Event('resize'));}catch(e){}},250);},0);
    let mod3d=null,on3d=false;
    const setMode=three=>{on3d=three;b2.classList.toggle('active',!three);b3.classList.toggle('active',three);if(b4)b4.style.display=three?'':'none';};
    b2.addEventListener('click',()=>{if(mod3d)mod3d.unmount();if(window.__tj3d)window.__tj3d.on=false;setMode(false);var nm=$('.site-map');if(nm){nm.style.visibility='';nm.style.pointerEvents='';}try{if(typeof map!=='undefined'&&map&&map.refresh)setTimeout(function(){map.refresh();},60);}catch(e){}});
    b3.addEventListener('click',async()=>{const list=[...selected.values()];if(!list.length){alert('필지를 먼저 선택하세요.');return;}const parcels=list.map(ringOf).filter(Boolean);const sl=window.__tj3dSlider||{};const lim=selectedSiteLimits(list,contexts);const allowedFar=Number(sl.allowedFar)||Number(lim.far)||Number(draft&&draft.fields&&draft.fields.far)||250;const allowedBcr=Number(sl.allowedBcr)||Number(lim.bcr)||Number(draft&&draft.fields&&draft.fields.bcr)||60;const bc=Number(sl.bcr)||Math.max(10,Math.min(80,Math.round(allowedBcr)));const heightLimit=Number(sl.heightLimit)||Number(lim.heightM)||null;const dataFloors=Number(lim.floors)>0?Math.floor(Number(lim.floors)):null;const allowedFl=Math.max(1,Math.min(Math.max(1,Math.floor(allowedFar/Math.max(bc,1))),heightLimit?Math.max(1,Math.floor(heightLimit/3.3)):Infinity,dataFloors||Infinity));const fl=Number(sl.floors)||allowedFl;const f=Math.round(bc*fl);const hh=Math.round(fl*3.3);try{if(!mod3d)mod3d=await import('./massing-inline.mjs?v=20261223-tone-mid-1');if(getComputedStyle(wrap3d).position==='static')wrap3d.style.position='relative';await mod3d.mount(wrap3d,parcels,{far:f,bcr:bc,floors:fl,height:hh,allowedFar:allowedFar,allowedBcr:allowedBcr,heightLimit:heightLimit,allowedFloors:allowedFl,setback:Number(sl.setback)||0,edgeSetbacks:(sl.edgeSetbacks||null)});if(window.__tj3dHideExisting&&mod3d.setExisting)mod3d.setExisting(true);window.__tj3d={mod:mod3d,on:true,update:function(opts){try{var l=[...selected.values()];var ps=l.map(ringOf).filter(Boolean);mod3d.update(ps,opts||{});}catch(e){}}};var nm3=$('.site-map');if(nm3){nm3.style.visibility='hidden';nm3.style.pointerEvents='none';}setMode(true);}catch(e){alert('3D 뷰를 불러오지 못했습니다.');console.error(e);}});
    b4.addEventListener('click',function(){const hide=!b4.classList.contains('active');b4.classList.toggle('active',hide);window.__tj3dHideExisting=hide;if(window.__tj3d&&window.__tj3d.mod&&window.__tj3d.mod.setExisting)window.__tj3d.mod.setExisting(hide);});
    console.log('[tj3d] toggle added');
  }
  if(wrap3d){var stBtn=$('[data-site="street"]'),barTop=$('.tj-2d3d');if(stBtn&&barTop&&stBtn.parentNode!==barTop){barTop.insertBefore(stBtn,barTop.children[2]||null);}if(!$('.tj-map-max-btn')){if(getComputedStyle(wrap3d).position==='static')wrap3d.style.position='relative';var mx=document.createElement('button');mx.type='button';mx.className='tj-map-max-btn';mx.textContent='확대';mx.addEventListener('click',function(){var on=wrap3d.classList.toggle('tj-map-max');mx.textContent=on?'축소':'확대';setTimeout(function(){try{if(typeof map!=='undefined'&&map&&map.refresh)map.refresh();}catch(e){}try{window.dispatchEvent(new Event('resize'));}catch(e){}},120);});wrap3d.appendChild(mx);}}
  (function(){var barTop=$('.tj-2d3d'),wrapEl=$('.site-map-wrap');if(!barTop||!wrapEl||barTop.querySelector('.tj-line-btn'))return;import('./archline.mjs?v=20261223-tone-mid-1').then(function(m){try{m.setupArchLine({bar:barTop,wrap:wrapEl,getRings:function(){try{return [...selected.values()].map(ringOf).filter(Boolean);}catch(e){return[];}},getBcr:function(){return Number(window.__tj3dSlider&&window.__tj3dSlider.bcr)||Number(draft&&draft.fields&&draft.fields.bcr)||60;},getUniform:function(){return Number(window.__tj3dSlider&&window.__tj3dSlider.setback)||0;},getMap:function(){return map;},getNaver:function(){return n;},onChange:function(p){try{window.__tj3dSlider=window.__tj3dSlider||{};window.__tj3dSlider.setback=p.uniform;window.__tj3dSlider.edgeSetbacks=p.edgeSetbacks;}catch(e){}if(window.__tj3d&&window.__tj3d.on&&window.__tj3d.update){try{window.__tj3d.update({setback:p.uniform,edgeSetbacks:p.edgeSetbacks});}catch(e){}}}});}catch(e){console.error('[tj3d] archline',e);}});})();
  setTimeout(function(){try{window.dispatchEvent(new Event('resize'));}catch(e){}},120);
}catch(e){console.error('[tj3d] init',e);}
try{
  const ic=$('.site-input-card');
  if(ic && !ic.querySelector('.tj-ctrl')){
    const ringOf2=f=>{try{const g=f.geometry;const rings=g.type==='MultiPolygon'?g.coordinates.map(p=>p[0]):[g.coordinates[0]];let best=null,ba=0;for(const r of rings){let a=0;for(let i=0;i<r.length;i++){const x1=r[i][0],y1=r[i][1],x2=r[(i+1)%r.length][0],y2=r[(i+1)%r.length][1];a+=x1*y2-x2*y1;}a=Math.abs(a);if(a>ba){ba=a;best=r;}}return best;}catch(e){return null;}};
    const p=document.createElement('div');p.className='tj-ctrl';
    p.innerHTML='<h3>새 건물 검토 (건폐율·층수)</h3><div class="tj-ctl-row"><label>건폐율 <b id="tj-bcr-v"></b></label><input id="tj-bcr" type="range" min="10" max="80" step="1"></div><div class="tj-ctl-row"><label>층수 <b id="tj-fl-v"></b></label><input id="tj-fl" type="range" min="1" max="60" step="1"></div><div class="tj-warn" id="tj-warn" style="display:none"></div><div class="tj-metrics" id="tj-metrics"></div>';
    var h2e=ic.querySelector('h2');if(h2e&&h2e.parentNode===ic){ic.insertBefore(p,h2e.nextSibling);}else{ic.insertBefore(p,ic.firstChild);}
    const bcrEl=p.querySelector('#tj-bcr'),flEl=p.querySelector('#tj-fl');
    const bcr0=Math.max(10,Math.min(80,Number(draft.fields.bcr)||60));
    const far0=Number(draft.fields.far)||250;
    let fl0=Math.max(1,Math.round((Number(draft.fields.height)||((far0/Math.max(bcr0,1))*3.3))/3.3));
    if(!isFinite(fl0)||fl0<1)fl0=Math.max(1,Math.floor(far0/Math.max(bcr0,1)));
    bcrEl.value=bcr0;flEl.value=fl0;
    const ringArea=r=>{if(!r||r.length<3)return 0;let lon0=0,lat0=0;for(const q of r){lon0+=q[0];lat0+=q[1];}lon0/=r.length;lat0/=r.length;const mLat=110540,mLng=111320*Math.cos(lat0*Math.PI/180);const pts=r.map(q=>[(q[0]-lon0)*mLng,(q[1]-lat0)*mLat]);let a=0;for(let i=0;i<pts.length;i++){const x1=pts[i][0],y1=pts[i][1],x2=pts[(i+1)%pts.length][0],y2=pts[(i+1)%pts.length][1];a+=x1*y2-x2*y1;}return Math.abs(a)/2;};
    const selArea=()=>{try{const res=selectedLedgerArea([...selected.values()]);if(res&&res.areaM2)return Math.round(res.areaM2);}catch(e){}let s=0;for(const f of selected.values()){const a=f.properties&&f.properties.officialAreaM2;if(a){s+=Number(a);continue;}const r=ringOf2(f);if(r)s+=ringArea(r);}return Math.round(s);};
    const sync=()=>{
      const list=[...selected.values()];
      const limits=selectedSiteLimits(list,contexts);
      const dataFar=Number(limits.far)>0?Number(limits.far):null;
      const dataBcr=Number(limits.bcr)>0?Number(limits.bcr):null;
      const heightLimit=Number(limits.heightM)>0?Number(limits.heightM):null;
      const dataFloors=Number(limits.floors)>0?Math.floor(Number(limits.floors)):null;
      const savedFar=Number(draft.fields.far)>0?Number(draft.fields.far):null;
      const savedBcr=Number(draft.fields.bcr)>0?Number(draft.fields.bcr):null;
      const allowedFar=dataFar??savedFar??250;
      const allowedBcr=dataBcr??savedBcr??60;
      const bcrSlider=Math.max(10,Math.min(80,Math.round(allowedBcr)));
      const sig=list.map(f=>f.id).sort().join(',')+'|'+allowedFar+'|'+allowedBcr+'|'+(heightLimit||'')+'|'+(dataFloors||'');
      const allowedFlFor=bc=>Math.max(1,Math.min(Math.max(1,Math.floor(allowedFar/Math.max(bc,1))),heightLimit>0?Math.max(1,Math.floor(heightLimit/3.3)):Infinity,dataFloors||Infinity));
      if(window.__tj3dSig!==sig){
        window.__tj3dSig=sig;
        const resetFl=allowedFlFor(bcrSlider);
        flEl.max=String(Math.min(200,Math.max(Math.ceil(resetFl*2),resetFl+5,2)));
        bcrEl.value=String(bcrSlider);
        flEl.value=String(resetFl);
      }
      const bcr=Number(bcrEl.value);
      let fl=Number(flEl.value);
      const allowedFl=allowedFlFor(bcr);
      const sMax=Math.min(200,Math.max(Math.ceil(allowedFl*2),allowedFl+5,2));
      flEl.max=String(sMax);
      if(fl>sMax){fl=sMax;flEl.value=String(fl);}
      if(!(fl>=1)){fl=1;flEl.value='1';}
      const over=fl>allowedFl;
      const overHeight=heightLimit!==null&&fl*3.3>heightLimit+0.05;
      const far=Math.round(bcr*fl);
      const height=Math.round(fl*3.3);
      const site=selArea();
      if(site>0){draft.fields.landArea=String(site);var laEl=document.getElementById('site-landArea');if(laEl)laEl.value=String(site);}
      draft.fields.bcr=String(bcr);draft.fields.far=String(far);draft.fields.height=String(height);
      draft.siteLimits=Object.assign({},limits,{appliedFar:allowedFar,appliedBcr:allowedBcr,appliedHeight:heightLimit,allowedFloors:allowedFl});
      const foot=Math.round(site*bcr/100),total=foot*fl;
      p.querySelector('#tj-bcr-v').textContent=bcr+'%';
      var flv=p.querySelector('#tj-fl-v');flv.textContent=fl+'층';flv.style.color=over?'#b91c1c':'';
      var wEl=p.querySelector('#tj-warn');
      if(wEl){
        if(over||overHeight){
          wEl.style.display='block';
          var wparts=[];
          if(over)wparts.push('허용 '+allowedFl+'층 초과');
          if(overHeight)wparts.push('높이제한 '+heightLimit+'m 초과');
          if(allowedFar)wparts.push('허용 용적률 '+Math.round(allowedFar)+'% 기준');
          wEl.textContent='⚠ '+wparts.join(' · ')+' — 인센티브·심의 필요';
        }else{wEl.style.display='none';}
      }
      var hLimitText=heightLimit!==null?' · 높이제한 '+Math.round(heightLimit)+'m':'';
      var baseFloorsText=dataFloors?' · 기준 '+dataFloors+'층':'';
      p.querySelector('#tj-metrics').innerHTML='<div class="tj-mass">새 건물: <b>'+fl+'층</b> · 높이 '+height+'m · 연면적 약 '+total.toLocaleString()+'㎡</div><div class="tj-hint2">허용 '+allowedFl+'층'+hLimitText+baseFloorsText+' · 최대 '+sMax+'층까지</div><div class="tj-farline">건폐율 '+bcr+'% · 용적률 <b>'+far+'%</b> / 허용 '+Math.round(allowedFar)+'%'+hLimitText+'</div><div class="tj-kv"><span>대지면적</span><b>'+site.toLocaleString()+'㎡</b></div><div class="tj-kv"><span>건축면적</span><b>'+foot.toLocaleString()+'㎡</b></div><div class="tj-kv"><span>연면적</span><b>'+total.toLocaleString()+'㎡</b></div><div class="tj-kv"><span>건폐율</span><b>'+bcr+'%</b></div><div class="tj-kv"><span>용적률</span><b>'+far+'% / 허용 '+Math.round(allowedFar)+'%</b></div>';
      window.__tj3dSlider=Object.assign({},window.__tj3dSlider,{bcr:bcr,floors:fl,allowedFar:allowedFar,allowedBcr:allowedBcr,heightLimit:heightLimit,allowedFloors:allowedFl,far:far,height:height,site:site,foot:foot,total:total});
      var _k=sig+'|'+far+'|'+bcr+'|'+fl+'|'+(heightLimit||'');
      if(window.__tj3dLast!==_k){window.__tj3dLast=_k;if(window.__tj3d&&window.__tj3d.on&&window.__tj3d.update)window.__tj3d.update({far:far,bcr:bcr,floors:fl,allowedFar:allowedFar,allowedBcr:allowedBcr,heightLimit:heightLimit,height:height});}
    };
    bcrEl.addEventListener('input',sync);flEl.addEventListener('input',sync);
    sync();setTimeout(sync,0);setTimeout(sync,400);setTimeout(sync,1200);setTimeout(sync,2500);if(window.__tj3dTimer)clearInterval(window.__tj3dTimer);window.__tj3dTimer=setInterval(function(){try{sync();}catch(e){}},900);
    try{var obs=new MutationObserver(function(){try{sync();}catch(e){}});var cnt=document.querySelector('.site-selection-count');if(cnt)obs.observe(cnt,{childList:true,characterData:true,subtree:true});var pl=document.querySelector('.site-parcel-list');if(pl)obs.observe(pl,{childList:true,subtree:true,attributes:true});var cl=document.querySelector('.site-context-list');if(cl)obs.observe(cl,{childList:true,subtree:true,characterData:true});var cc2=document.querySelector('.site-context-card');if(cc2)obs.observe(cc2,{childList:true,subtree:true});var rs=document.querySelector('.site-ratio-source');if(rs)obs.observe(rs,{childList:true,subtree:true,characterData:true});}catch(e){};
    console.log('[tj3d] card controls added');
  }
}catch(e){console.error('[tj3d] card',e);}
try{
  if(!root.__tj3dWired){root.__tj3dWired=true;root.addEventListener('click',function(e){var t=e.target;if(!t||!t.closest)return;if(t.closest('[data-site="export"]')||t.closest('[data-site="request-architect"]')){var n=0,it=setInterval(function(){n++;if(tjAppendReview()||n>30)clearInterval(it);},120);}});}
  function tjAppendReview(){try{var ta=document.querySelector('dialog textarea');if(!ta||ta.value.indexOf('터잡이 3D 규모 검토')>=0)return false;var sl=window.__tj3dSlider||{};var unit=Number((document.getElementById('site-unitCost')||{}).value)||Number(draft.unitCost)||1000;var totalM2=Number(sl.total)||0;var pyeong=totalM2/3.3058;var costMan=Math.round(pyeong*unit);var line='\n--- 터잡이 3D 규모 검토 ---\n[기존·법정] 허용 용적률 '+Math.round(sl.allowedFar||0)+'% · 건폐율 '+Math.round(sl.allowedBcr||sl.bcr||0)+'%'+(sl.heightLimit?' · 높이제한 '+Math.round(sl.heightLimit)+'m':'')+'\n[조정 매스] '+(sl.floors||'-')+'층 · 건폐율 '+(sl.bcr||'-')+'% · 용적률 '+(sl.far||'-')+'%\n대지 '+Number(sl.site||0).toLocaleString()+'㎡ · 건축 '+Number(sl.foot||0).toLocaleString()+'㎡ · 연면적 '+Number(totalM2).toLocaleString()+'㎡\n평당 공사비 '+unit+'만원 → 총 공사비 약 '+Math.round(costMan/10000).toLocaleString()+'억원(참고)';ta.value+=line;return true;}catch(e){return false;}}

}catch(e){console.error('[tj3d] export',e);}
  $('#site-search').before($('.site-map-wrap'));
  const areaText=m2=>`${(Number(m2)*(draft.areaUnit==='pyeong'?121/400:1)).toLocaleString('ko-KR',{maximumFractionDigits:2})}${draft.areaUnit==='pyeong'?'평':'㎡'}`;
  const estimate=()=>constructionEstimate(draft.fields,draft.unitCost);
  function showCosts(){}
  function syncAreaInput(){
    $('#site-landArea').value=draft.fields.landArea?String(Number((Number(draft.fields.landArea)*(draft.areaUnit==='pyeong'?121/400:1)).toFixed(8))):'';
    $('#site-landArea').nextElementSibling.textContent=draft.areaUnit==='pyeong'?'평':'㎡';
    showCosts();
  }
  $('.site-input-grid').insertAdjacentHTML('beforebegin',`<div class="site-unit-controls" role="group" aria-label="면적 단위"><button type="button" class="outline" data-site="unit" data-unit="m2" aria-pressed="${draft.areaUnit==='m2'}">㎡</button><button type="button" class="outline" data-site="unit" data-unit="pyeong" aria-pressed="${draft.areaUnit==='pyeong'}">평</button></div>`);
  syncAreaInput();
  $('.site-input-grid').insertAdjacentHTML('afterend','<div class="site-ratio-source" aria-live="polite"></div><button class="site-ratio-reset" type="button" data-site="reset-ratios">저장된 기준 다시 적용</button>');
  $('.site-col-primary').insertAdjacentHTML('beforeend','<section class="site-context-card" aria-label="이 땅에서 확인할 사항"><h2><span>03</span> 이 땅에서 확인할 사항</h2><p class="case-note">대장과 등기부터 확인하고, 그 아래에서 구역·도로·지구단위계획을 함께 살펴보세요.</p><div class="document-list site-document-actions"><div><span class="document-symbol">01</span><div><b>건축물대장</b><p>주소가 같은 표제부·총괄표제부 후보</p></div><button class="outline" data-site="documents" data-document="building" type="button" aria-expanded="false">건축물대장 보기</button></div><div><span class="document-symbol">02</span><div><b>토지(임야)대장</b><p>선택 필지의 공부상 토지 기록</p></div><button class="outline" data-site="documents" data-document="land" type="button" aria-expanded="false">토지대장 보기</button></div><div><span class="document-symbol">03</span><div><b>등기사항증명서</b><p>인터넷등기소에서 직접 열람</p></div><div class="document-actions"><button class="outline" data-site="copy-registry-address" type="button" disabled>필지 주소 복사</button><a class="outline" href="https://www.iros.go.kr/" target="_blank" rel="noopener noreferrer">열람·발급 ↗</a></div></div></div><div class="site-document-status" role="status"></div><div class="site-document-result building-records" hidden></div><div class="site-context-divider"><span>필지별 확인사항</span></div><div class="site-context-list" aria-live="polite"></div></section>');
  $('.site-col-aside').insertAdjacentHTML('beforeend','<section class="site-architect-card" aria-label="입점 건축사"><h2><span>04</span> 입점 건축사</h2><p class="case-note">검토한 필지와 조건을 건축사에게 보내면, 가능한 건축사가 직접 연락드려요.</p><input type="search" class="site-architect-search" data-architect-search placeholder="사무소(사업자) 이름·지역·분야로 찾기" aria-label="입점 건축사 검색"><div class="site-architect-list" aria-live="polite"></div><button class="primary" data-site="request-architect" type="button" disabled>건축사에게 검토받기</button><p class="site-architect-status" role="status"></p></section>');
  $('#site-inputs').insertAdjacentHTML('beforeend','<div class="site-save-actions"><button class="outline" data-site="save" type="button">검토 저장</button><button class="outline" data-site="export" type="button">검토 내보내기</button></div>');
  function renderContext() {
    const list=[...selected.values()],limits=syncSiteRatios(draft,list,contexts);
    for(const field of ['far','bcr','height'])$('#site-'+field).value=draft.fields[field];
    showCosts();
    const manual=['far','bcr','height'].some(f=>draft.ratioManual?.[f]);
    const loaded=!list.some(f=>!contexts.has(f.id));
    const sources=[...new Set([limits.farSource,limits.bcrSource,limits.heightSource].filter(Boolean))].map(siteLimitSourceLabel);
    const applied=[limits.far!==null,limits.bcr!==null,limits.heightM!==null].some(Boolean);
    $('.site-ratio-source').textContent=!list.length?'필지를 선택하면 용적률·건폐율이 자동으로 채워져요.':manual?'직접 수정한 검토값을 사용하고 있어요.':
      !loaded?'선택한 필지의 기준을 불러오고 있어요.':
      applied?`저장된 ${sources.join(' · ')||'기준'}을 적용했어요.${limits.heightM!==null?` 높이제한 ${limits.heightM}m 포함.`:''}`:
      '값이 다르거나 미확정인 항목은 자동 입력하지 않아요. 아래 필지별 기준을 확인해 주세요.';
    $('.site-context-list').innerHTML=list.length?list.map(f=>renderSiteContext(f,contexts.get(f.id))).join(''):'<p class="site-context-empty">필지를 선택하면 해당 정보를 보여드려요.</p>';
    $('[data-site=reset-ratios]').disabled=!list.length;
    for(const control of root.querySelectorAll('.site-document-actions button'))control.disabled=!list.length;
    // 필지를 선택하면 03번 확인사항이 바로 활성화된다.
    $('.site-context-card').classList.toggle('is-active',list.length>0);
    renderArchitects();
  }
  function renderArchitects() {
    const host=$('.site-architect-list');if(!host)return;
    const query=architectQuery.trim().toLowerCase();
    const list=query?architects.filter(a=>[a.officeName,a.businessName,a.representativeName,a.regions,a.specialties,a.address].filter(Boolean).join(' ').toLowerCase().includes(query)):architects;
    const search=$('[data-architect-search]');if(search)search.hidden=!architects.length;
    host.innerHTML=!architects.length?'<p class="site-architect-empty">아직 등록된 입점 건축사가 없어요.</p>':
      list.length?list.map(architectCardMarkup).join(''):'<p class="site-architect-empty">검색과 일치하는 건축사가 없어요.</p>';
    galleryTimers?.();galleryTimers=initArchitectGalleries(host);
    const request=$('[data-site=request-architect]');
    if(request){
      request.disabled=!selected.size||!architects.length;
      if(!architects.length)request.textContent='등록된 건축사가 없어요';
      else if(!selected.size)request.textContent='필지를 먼저 선택하세요';
      else request.textContent='건축사에게 검토받기';
    }
  }
  async function loadArchitects() {
    try { architects=await fetchArchitects(); } catch { architects=[]; }
    if(!disposed)renderArchitects();
  }
  async function copyText(text,statusTarget) {
    try {await navigator.clipboard.writeText(text);statusTarget.textContent='필지 주소를 복사했어요.';}
    catch {statusTarget.textContent='주소를 선택해 복사해 주세요.';}
  }
  function chooseRegistryAddress() {
    const list=[...selected.values()],status=$('.site-document-status');
    if(!list.length){status.textContent='먼저 필지를 선택해 주세요.';return;}
    if(list.length===1){copyText(list[0].properties.address||list[0].id,status);return;}
    const before=document.activeElement,d=document.createElement('dialog');d.className='save-dialog address-choice-dialog';d.setAttribute('aria-labelledby','address-choice-title');
    d.innerHTML=`<h2 id="address-choice-title">복사할 필지를 선택하세요</h2><div class="address-choice-list">${list.map(f=>`<button class="outline" type="button" data-address="${esc(f.properties.address||f.id)}">${esc(f.properties.address||f.id)}</button>`).join('')}</div><div class="export-actions"><button class="outline" data-close type="button">닫기</button></div><p class="case-note" role="status"></p>`;
    d.addEventListener('click',event=>{const item=event.target.closest('[data-address]');if(item)copyText(item.dataset.address,d.querySelector('[role=status]')).then(()=>setTimeout(()=>d.close(),350));if(event.target.closest('[data-close]'))d.close();});
    d.addEventListener('close',()=>{d.remove();before?.focus();});document.body.append(d);d.showModal();
  }
  function openArchitectRequest(values) {
    const list=[...selected.values()];
    const address=list.length===1?(list[0].properties.address||list[0].id):`${list[0].properties.address||list[0].id} 외 ${list.length-1}필지`;
    const summary=['터잡이 건축사 검토 요청','주소: '+address,'필지번호: '+list.map(f=>f.id).join(', '),
      `대지면적: ${values.landArea??'미입력'}㎡`,values.far?`용적률: ${values.far}%`:'',values.bcr?`건폐율: ${values.bcr}%`:'',values.height?`높이: ${values.height}m`:'',draft.memo?'메모: '+draft.memo:''].filter(Boolean).join('\n');
    const contacts=architects.map(a=>{const hasContact=a.kakaoUrl||a.phone||a.websiteUrl||a.email;return `<div class="architect-contact"><div><b>${esc(a.officeName)}</b><small>${esc([a.representativeName,a.phone].filter(Boolean).join(' · ')||'건축사')}</small></div><div class="architect-contact-links">${hasContact?architectLinks(a):'<span class="case-note">등록된 연락처가 없어요</span>'}</div></div>`;}).join('');
    const before=document.activeElement,d=document.createElement('dialog');d.className='save-dialog';d.setAttribute('aria-labelledby','architect-request-title');
    d.innerHTML=`<h2 id="architect-request-title">건축사에게 검토받기</h2><p class="case-note">아래 검토 요약을 복사해 입점 건축사에게 카카오톡·전화·이메일로 보내주세요.</p><textarea rows="8" readonly></textarea><div class="architect-contact-list">${contacts}</div><div class="export-actions"><button class="outline" data-copy type="button">검토 요약 복사</button><button class="outline" data-close type="button">닫기</button></div><p class="case-note" role="status"></p>`;
    d.querySelector('textarea').value=summary;
    d.querySelector('[data-copy]').onclick=async()=>{try{await navigator.clipboard.writeText(summary);d.querySelector('[role=status]').textContent='검토 요약을 복사했어요.';}catch{d.querySelector('textarea').select();d.querySelector('[role=status]').textContent='선택된 내용을 복사해 주세요.';}};
    d.querySelector('[data-close]').onclick=()=>d.close();
    d.addEventListener('close',()=>{d.remove();before?.focus();});document.body.append(d);d.showModal();
  }
  async function loadDocuments(kind) {
    const list=[...selected.values()],host=$('.site-document-result'),status=$('.site-document-status');
    const active=root.querySelector(`[data-site=documents][data-document="${kind}"]`);
    if(!list.length){status.textContent='먼저 필지를 선택해 주세요.';host.hidden=true;return;}
    if(!host.hidden&&host.dataset.kind===kind){host.hidden=true;active?.setAttribute('aria-expanded','false');if(active)active.textContent=kind==='building'?'건축물대장 보기':'토지대장 보기';return;}
    for(const button of root.querySelectorAll('[data-site=documents]')){button.setAttribute('aria-expanded',String(button===active));button.textContent=button.dataset.document==='building'?(button===active?'대장 접기':'건축물대장 보기'):(button===active?'대장 접기':'토지대장 보기');}
    host.hidden=false;host.dataset.kind=kind;host.innerHTML='<p role="status">선택 필지의 자료를 불러오고 있어요.</p>';status.textContent='';
    const rows=[];
    for(const feature of list) {
      try {
        if(!documentCache.has(feature.id))documentCache.set(feature.id,apiFetch(`/api/parcel-documents/${encodeURIComponent(feature.id)}`,{signal:abort.signal}).then(async response=>{
          const data=await response.json();if(!response.ok||data.status!=='ready')throw new Error();return data;
        }).catch(error=>{documentCache.delete(feature.id);throw error;}));
        const data=await documentCache.get(feature.id);
        rows.push(`<article class="site-document-parcel"><h4>${esc(feature.properties.address||feature.id)}</h4>${kind==='building'?renderBuildingRecords(data.building):renderLandRecord(data.land)}</article>`);
      } catch {rows.push(`<article class="site-document-parcel"><h4>${esc(feature.properties.address||feature.id)}</h4><p>${kind==='building'?'건축물대장':'토지대장'} 자료를 불러오지 못했어요.</p></article>`);}
      if(disposed)return;
    }
    host.innerHTML=rows.join('')+'<p class="register-source">선택 필지 기준의 보유 자료 조회입니다. 발급 원본 서류나 권리관계 확정 자료는 아니에요.</p>';
  }
  async function loadContext() {
    const current=++contextVersion,list=[...selected.values()];renderContext();
    const queue=list.filter(f=>!contexts.has(f.id));
    async function worker() {
      while(queue.length&&!disposed&&current===contextVersion) {
        const f=queue.shift();
        try {
          if(!pending.has(f.id))pending.set(f.id,Promise.all([
            apiFetch(`/api/parcel-context/${encodeURIComponent(f.id)}`,{signal:abort.signal}).then(async response=>{
              const data=await response.json();if(!response.ok||!['ready','partial'].includes(data.status)||data.pnu!==f.id)throw new Error();return data;
            }),
            apiFetch(`/api/land-use/${encodeURIComponent(f.id)}`,{signal:abort.signal}).then(r=>r.json()).catch(()=>null),
            apiFetch(`/api/redevelop-included/${encodeURIComponent(f.id)}`,{signal:abort.signal}).then(r=>r.json()).catch(()=>null),
          ]).then(([context,landUse,redevelop])=>Object.assign({},context,{landUse,redevelop})).finally(()=>pending.delete(f.id)));
          contexts.set(f.id,await pending.get(f.id));
        } catch {if(!disposed)contexts.set(f.id,{status:'error'});}
        if(!disposed&&current===contextVersion){clearSummary();renderContext();}
      }
    }
    await Promise.all([worker(),worker()]);
  }
  function renderParcels(fit=false) {
    draft.selected=[...selected.values()];
    const key=selectionKey(draft.selected);
    if(lastSelection!==key){lastSelection=key;clearSummary();loadContext();}
    const ledger=selectedLedgerArea(draft.selected);
    $('.site-ledger-summary').innerHTML=ledger.status==='ready'?`<span>선택 필지 공부상 면적 합계</span><strong>${ledger.areaM2.toLocaleString('ko-KR',{maximumFractionDigits:5})}㎡</strong><small>${ledger.count}개 필지 · 토지대장 파일 ${esc(ledger.date)} 기준</small><button class="outline" type="button" data-site="apply-ledger">이 면적으로 검토하기</button>`:
      `<span>선택 필지 공부상 면적</span><p>${ledger.status==='empty'?'필지를 선택하면 공부상 면적을 확인할 수 있어요.':ledger.status==='mixed-dates'?'서로 다른 기준일의 자료여서 합계를 적용하지 않았어요.':`${ledger.count}개 중 ${ledger.covered}개 필지의 면적을 확인했어요. 전체 면적을 확인한 뒤 합계를 사용할 수 있어요.`}</p>`;
    $('.site-parcel-list').innerHTML=features.map(f=>`<button type="button" data-site="toggle" data-pnu="${esc(f.id)}" aria-pressed="${selected.has(f.id)}"><span aria-hidden="true">${selected.has(f.id)?'✓':'＋'}</span><span>${esc(f.properties.address||`필지 ${f.id}`)}</span></button>`).join('');
    $('.site-selection-count').textContent=`선택한 필지 ${selected.size}개`;
    if(!map||!n)return;
    map.data.forEach(f=>map.data.removeFeature(f));
    map.data.addGeoJson({type:'FeatureCollection',features});
    map.data.setStyle(feature=>({fillColor:selected.has(feature.getProperty('pnu'))?'#3b82f6':'#ffffff',fillOpacity:selected.has(feature.getProperty('pnu'))?.55:.15,strokeColor:selected.has(feature.getProperty('pnu'))?'#2563eb':'#94a3b8',strokeWeight:selected.has(feature.getProperty('pnu'))?3:1,clickable:true}));
    if(fit&&features.length) {
      const bounds=new n.LatLngBounds();
      for(const f of features)for(const ring of (f.geometry.type==='MultiPolygon'?f.geometry.coordinates.flat():f.geometry.coordinates))for(const [lng,lat] of ring)bounds.extend(new n.LatLng(lat,lng));
      map.fitBounds(bounds,{top:50,right:50,bottom:50,left:50});
    }
  }
  function pRings(f){try{const g=f&&f.geometry;if(!g)return[];if(g.type==='Polygon')return g.coordinates;if(g.type==='MultiPolygon'){const o=[];for(const poly of g.coordinates)for(const r of poly)o.push(r);return o;}return[];}catch(e){return[];}}
  function ptSeg(px,py,ax,ay,bx,by){const dx=bx-ax,dy=by-ay;const l2=dx*dx+dy*dy;let t=l2?((px-ax)*dx+(py-ay)*dy)/l2:0;if(t<0)t=0;else if(t>1)t=1;return Math.hypot(px-(ax+t*dx),py-(ay+t*dy));}
  function ringsTouch(ra,rb,tol){if(!ra||!rb)return false;for(let i=0;i<ra.length-1;i++){const ax=ra[i][0],ay=ra[i][1],bx=ra[i+1][0],by=ra[i+1][1];for(let j=0;j<rb.length-1;j++){const cx=rb[j][0],cy=rb[j][1],dx=rb[j+1][0],dy=rb[j+1][1];if(Math.min(ptSeg(ax,ay,cx,cy,dx,dy),ptSeg(bx,by,cx,cy,dx,dy),ptSeg(cx,cy,ax,ay,bx,by),ptSeg(dx,dy,ax,ay,bx,by))<=tol)return true;}}return false;}
  function touchesSelection(feature){const ra=pRings(feature);for(const sel of selected.values()){const rb=pRings(sel);for(const a of ra)for(const b of rb)if(ringsTouch(a,b,2e-6))return true;}return false;}
  function toggle(pnu,{fit=false}={}) {
    if(restoring)return;
    const feature=features.find(f=>f.id===pnu);if(!feature)return;
    if(selected.has(pnu))selected.delete(pnu);
    else if(selected.size<20){if(selected.size===0||touchesSelection(feature)){selected.set(pnu,feature);}else{selected.clear();selected.set(pnu,feature);}}
    else {$('.site-search-status').textContent='한 번에 최대 20개 필지를 선택할 수 있어요.';return;}
    if(draft.areaSelectionKey&&draft.areaSelectionKey!==[...selected.keys()].sort().join(',')) {
      draft.fields.landArea='';draft.areaSelectionKey=null;draft.areaSource='선택 변경 · 공부상 면적 다시 적용';
      $('#site-landArea').value='';$('.site-area-source').textContent=draft.areaSource;
    }
    const address=selected.has(pnu)?feature.properties.address:[...selected.values()].at(-1)?.properties.address;
    draft.address=address||'';$('#site-address').value=draft.address;
    clearSummary();renderParcels(fit);
  }
  async function search(query,{seed=false,fit=true,clickPoint=null}={}) {
    const current=++version,key=new URLSearchParams(query).toString();
    $('.site-search-status').textContent='필지를 찾고 있어요.';
    try {
      let data=cache.get(key);
      if(!data){const response=await apiFetch(`/api/site-parcels?${key}`,{signal:abort.signal});data=await response.json();if(!response.ok||data.status!=='ready')throw new Error();cache.set(key,data);}
      if(disposed||current!==version)return;
      const incoming=data.features;
      if(seed&&incoming.length===1){selected.set(incoming[0].id,incoming[0]);draft.initialPnu=null;}
      features=[...new Map([...selected.values(),...incoming].map(f=>[f.id,f])).values()];
      $('.site-search-status').textContent=incoming.length?`${incoming.length}개 필지를 찾았어요.${data.truncated?' 가까운 40개까지 표시해요.':''}${data.excluded?' 경계를 확인할 수 없는 자료는 제외했어요.':''}`:'일치하는 필지를 찾지 못했어요. 전체 지번 주소나 필지번호를 확인해 주세요.';
      if(!seed&&!clickPoint&&incoming.length===1&&!selected.has(incoming[0].id)){toggle(incoming[0].id,{fit:true});return;}
      renderParcels(fit);
      if(clickPoint){
        const ringContains=ring=>{let inside=false;for(let i=0,j=ring.length-1;i<ring.length;j=i++){const [x,y]=ring[i],[a,b]=ring[j];if((y>clickPoint.lat)!==(b>clickPoint.lat)&&clickPoint.lng<(a-x)*(clickPoint.lat-y)/(b-y)+x)inside=!inside;}return inside;};
        const hit=incoming.find(f=>(f.geometry.type==='MultiPolygon'?f.geometry.coordinates:[f.geometry.coordinates]).some(poly=>ringContains(poly[0])&&!poly.slice(1).some(ringContains)));
        if(hit&&!selected.has(hit.id))toggle(hit.id);
        else $('.site-search-status').textContent='이 위치의 필지를 확인하지 못했어요. 표시된 필지 경계를 눌러 주세요.';
      }
    } catch {if(!disposed&&current===version)$('.site-search-status').textContent='필지를 불러오지 못했어요. 다시 시도해 주세요.';}
  }
  const mapError=message=>{if(disposed)return;$('.site-map-status').textContent=message;$('[data-site=nearby]').disabled=true;};
  window.addEventListener('teojabi-map-auth-error',e=>mapError(e.detail),{signal:abort.signal});
  const refreshMapSize=()=>{if(!disposed&&map&&n)n.Event.trigger(map,'resize');};
  async function startMap() {
    try {
      n=await loadNaverMaps();if(disposed)return;
      map=new n.Map($('.site-map'),{center:new n.LatLng(37.566,126.992),zoom:14,minZoom:10,maxZoom:21,zoomControl:false,scaleControl:true,mapDataControl:true});
      let parcelClickedAt=0;
      listeners.push(n.Event.addListener(map.data,'click',e=>{if(window.__tjArchLineOpen)return;parcelClickedAt=Date.now();++version;toggle(String(e.feature.getProperty('pnu')));}));
      listeners.push(n.Event.addListener(map,'click',e=>{if(window.__tjArchLineOpen)return;if(restoring||Date.now()-parcelClickedAt<200)return;const point={lat:e.coord.lat(),lng:e.coord.lng()};search(point,{fit:false,clickPoint:point});}));
      observer=new ResizeObserver(refreshMapSize);observer.observe($('.site-map'));
      requestAnimationFrame(refreshMapSize);
      setTimeout(refreshMapSize,240);
      setTimeout(refreshMapSize,900);
      window.addEventListener('resize',refreshMapSize,{signal:abort.signal});
      window.addEventListener('orientationchange',refreshMapSize,{signal:abort.signal});
      $('[data-site=nearby]').disabled=restoring;$('[data-site=street]').disabled=false;$('[data-site=cadastral]').disabled=false;$('.site-map-status').textContent='지도를 누르면 주소가 자동으로 입력돼요. 파란색이 선택한 필지예요.';renderParcels(true);
    } catch(error){mapError(error.message||'지도를 불러오지 못했어요. 주소 검색과 목록으로 필지를 선택할 수 있어요.');}
  }
  root.addEventListener('click',async e=>{
    const button=e.target.closest('[data-site]');if(!button||button.disabled)return;
    if(button.dataset.site==='back')onBack();
    if(button.dataset.site==='cadastral'){if(map&&n){cadastralLayer??=new n.CadastralLayer();cadastralVisible=!cadastralVisible;cadastralLayer.setMap(cadastralVisible?map:null);button.setAttribute('aria-pressed',String(cadastralVisible));}return;}
    if(button.dataset.site==='unit'){draft.areaUnit=button.dataset.unit;syncAreaInput();for(const b of root.querySelectorAll('[data-site=unit]'))b.setAttribute('aria-pressed',String(b.dataset.unit===draft.areaUnit));clearSummary();}
    if(['save','export'].includes(button.dataset.site)){
      const checked=validateSiteInputs(draft.fields,selected.size);if(!checked.ok){$('.site-input-error').textContent=checked.message;return;}
      if(restoring){$('.site-input-error').textContent='저장한 필지를 불러오는 중이에요.';return;}
      const payload={name:draft.name||draft.address||'내 땅 검토',pnus:[...selected.keys()],fields:checked.values,memo:draft.memo||''};
      if(button.dataset.site==='save'){await saveNamed('analysis',payload);return;}
      if(!estimate()){$('.site-input-error').textContent='공사비 계산을 위해 용적률과 0보다 큰 평당 공사비를 입력해 주세요.';return;}
      openReviewExport({...payload,estimate:estimate()});
    }
    if(button.dataset.site==='reset-ratios'){draft.ratioManual={};clearSummary();renderContext();}
    if(button.dataset.site==='retry-context'){
      for(const [id,data] of contexts)if(data.status!=='ready')contexts.delete(id);
      loadContext();
    }
    if(button.dataset.site==='documents')loadDocuments(button.dataset.document);
    if(button.dataset.site==='landuse-toggle'){const panel=button.parentElement&&button.parentElement.querySelector('.site-inline-panel');if(panel){panel.hidden=!panel.hidden;button.setAttribute('aria-expanded',String(!panel.hidden));}}
    if(button.dataset.site==='copy-registry-address')chooseRegistryAddress();
    if(button.dataset.site==='request-architect'){
      const checked=validateSiteInputs(draft.fields,selected.size);
      if(!selected.size){$('.site-architect-status').textContent='먼저 검토할 필지를 선택해 주세요.';return;}
      if(!checked.ok){$('.site-architect-status').textContent=checked.message;return;}
      if(!architects.length){$('.site-architect-status').textContent='아직 입점 건축사가 없어요. 입점 신청을 기다리고 있어요.';return;}
      $('.site-architect-status').textContent='';
      openArchitectRequest(checked.values);
    }
    if(button.dataset.site==='toggle')toggle(button.dataset.pnu);
    if(button.dataset.site==='apply-ledger') {
      const ledger=selectedLedgerArea([...selected.values()]);
      if(ledger.status==='ready') {
        draft.fields.landArea=String(ledger.areaM2);draft.areaSource=`토지대장 합계 · 선택 ${ledger.count}개 필지`;
        draft.areaSelectionKey=[...selected.keys()].sort().join(',');
        syncAreaInput();$('.site-area-source').textContent=draft.areaSource;
        clearSummary();$('#site-landArea').focus({preventScroll:true});
      }
    }
    if(button.dataset.site==='nearby'&&map){
      button.disabled=true;button.textContent='필지 불러오는 중…';
      const center=map.getCenter();
      try{await search({lat:center.lat(),lng:center.lng()},{fit:false});}
      finally{if(!disposed){button.disabled=false;button.textContent='필지 선택';button.setAttribute('aria-pressed',String(features.length>0));$('.site-map-status').textContent=features.length?'필지 경계를 표시했어요. 원하는 필지를 눌러 선택하세요.':'이 위치의 필지를 찾지 못했어요. 지도를 이동해 다시 눌러 주세요.';}}
    }
    if(button.dataset.site==='street'){
      const first=[...selected.values()][0];
      const position=first?featureCentroid(first):(map?{lat:map.getCenter().lat(),lng:map.getCenter().lng()}:null);
      if(!position){$('.site-map-status').textContent='지도를 불러온 뒤 거리뷰를 열 수 있어요.';return;}
      openStreetView(position,first?.properties?.address||draft.address||'선택한 위치');
    }
  },{signal:abort.signal});
  root.addEventListener('submit',e=>{
    if(e.target.id==='site-search') {
      e.preventDefault();if(restoring)return;const address=$('#site-address').value.trim();draft.address=address;
      if(address.length<3){$('.site-search-status').textContent='동·지번 주소 또는 19자리 필지번호를 입력해 주세요. 예: 시흥동 999-45';return;}
      search(/^\d{19}$/.test(address)?{pnu:address}:{address});
    }
    if(e.target.id==='site-inputs') {
      e.preventDefault();const result=validateSiteInputs(draft.fields,selected.size);
      $('.site-input-error').textContent=result.ok?'':result.message;
      if(!result.ok){$('.site-input-summary').hidden=true;return;}
      const summary=$('.site-input-summary');summary.hidden=false;
      summary.innerHTML=`<h3>검토 조건을 정리했어요.</h3><p>선택 필지 ${selected.size}개 · 대지면적 ${areaText(result.values.landArea)}</p><p>${[['far','용적률','%'],['bcr','건폐율','%'],['height','높이','m']].filter(([k])=>result.values[k]!=null).map(([k,label,unit])=>`${label} ${result.values[k]}${unit}`).join(' · ')||'용적률·건폐율·높이는 아직 입력하지 않았어요.'}</p>${draft.memo?`<p>${esc(draft.memo)}</p>`:''}<small>입력한 검토 조건이며, 신축 가능 여부나 허가 규모를 판정한 결과는 아니에요.</small>`;
      const v=result.values,fmt=n=>n.toLocaleString('ko-KR',{maximumFractionDigits:2});
      summary.insertAdjacentHTML('beforeend',`<div class="site-scale-results">${v.bcr?`<div><span>건폐율로 계산한 건축면적</span><strong>${areaText(v.landArea*v.bcr/100)}</strong></div>`:''}${v.far?`<div><span>용적률 산정 연면적</span><strong>${areaText(v.landArea*v.far/100)}</strong></div>`:''}</div><small>입력한 면적 × 비율로 계산한 참고 규모예요. 지구단위계획·도로·주차·높이 등 개별 조건은 별도로 검토해 주세요.</small>`);
      const cost=constructionEstimate(v,draft.unitCost,v.far?v.landArea*v.far/100:null);
      if(cost)summary.insertAdjacentHTML('beforeend',`<div class="site-cost-summary"><h4>예상 공사비</h4><div><span>평당 공사비</span><strong>${cost.unitCostManwon.toLocaleString('ko-KR',{maximumFractionDigits:1})}만원</strong></div><div><span>검토 연면적</span><strong>${areaText(cost.floorAreaM2)}</strong></div><div><span>예상 공사비</span><strong>${(cost.constructionWon/1e8).toLocaleString('ko-KR',{maximumFractionDigits:2})}억원</strong></div><div><span>설계비 5%</span><strong>${(cost.designWon/10000).toLocaleString('ko-KR',{maximumFractionDigits:0})}만원</strong></div><small>평당 공사비는 입력값 기준이며, 지하층·철거비·세금·금융비용 등은 포함하지 않은 개략 계산이에요.</small></div>`);
    }
  },{signal:abort.signal});
  root.addEventListener('input',e=>{
    if(e.target.matches('[data-architect-search]')){architectQuery=e.target.value;renderArchitects();return;}
    if(e.target.closest('#site-inputs')) {
      if(['far','bcr','height'].includes(e.target.name)){
        draft.ratioManual??={};draft.ratioManual[e.target.name]=true;
        $('.site-ratio-source').textContent='직접 수정한 검토값을 사용하고 있어요.';
      }
      if(e.target.name==='unitCost')draft.unitCost=e.target.value;
      if(e.target.name in draft.fields){draft.fields[e.target.name]=e.target.name==='landArea'&&draft.areaUnit==='pyeong'?(e.target.value?String(Number(e.target.value)*400/121):''):e.target.value;if(e.target.name==='landArea'){draft.areaSelectionKey=null;draft.areaSource='직접 입력';$('.site-area-source').textContent='직접 입력 · 선택한 전체 대지의 면적인지 확인해 주세요.';}}
      if(e.target.id==='site-memo')draft.memo=e.target.value;clearSummary();showCosts();
    }
  },{signal:abort.signal});
  async function restoreSaved(){
    const saved=draft.restore;if(!saved)return;restoring=true;
    for(const control of root.querySelectorAll('#site-inputs input,#site-inputs textarea,#site-inputs button'))control.disabled=true;
    $('#site-search button').disabled=true;$('[data-site=nearby]').disabled=true;
    for(const pnu of saved.pnus){if(disposed)return;await search({pnu},{seed:true,fit:false});}
    if(disposed)return;
    if(saved.pnus.every(pnu=>selected.has(pnu))){
      draft.fields=Object.fromEntries(Object.entries(saved.fields).map(([k,v])=>[k,v==null?'':String(v)]));
      draft.ratioSelectionKey=selectionKey([...selected.values()]);draft.ratioManual={far:true,bcr:true,height:true};draft.areaSelectionKey=draft.ratioSelectionKey;draft.areaSource='저장 당시 검토값';
      for(const [k,v] of Object.entries(draft.fields))$('#site-'+k).value=v;
      $('.site-area-source').textContent='저장 당시 검토값 · 아래 현재 기준과 함께 확인해 주세요.';renderContext();
    }else{$('.site-search-status').textContent='일부 필지를 다시 찾지 못했어요. 전체 면적과 검토값을 확인해 주세요.';draft.fields.landArea='';$('#site-landArea').value='';}
    draft.restore=null;restoring=false;$('#site-search button').disabled=false;$('[data-site=nearby]').disabled=!map;
    for(const control of root.querySelectorAll('#site-inputs input,#site-inputs textarea,#site-inputs button'))control.disabled=false;
    syncAreaInput();renderParcels(true);
  }
  $('#site-address').placeholder='예: 시흥동 999-45 (구·시 이름 생략 가능)';
  renderParcels();startMap();loadArchitects();if(draft.restore)restoreSaved();else if(draft.initialPnu)search({pnu:draft.initialPnu},{seed:true});
  return ()=>{disposed=true;abort.abort();observer?.disconnect();galleryTimers?.();for(const l of listeners){try{n.Event.removeListener(l);}catch{}}try{map?.destroy();}catch{}};
}



