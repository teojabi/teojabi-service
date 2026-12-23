import { renderInlineContext } from './inline-context.mjs';
import { renderLandUse } from './landuse-context.mjs';
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const areaText=m2=>Number(m2)>=10000?`${Math.round(m2/10000).toLocaleString('ko-KR')}만㎡`:(Number(m2)>0?`${Math.round(m2).toLocaleString('ko-KR')}㎡`:'');
// 포함된 도시계획사업의 사업 내용 한 줄 요약.
function projectMeta(z){
  const bits=[];
  if(z.stage)bits.push(`추진단계 ${z.stage}`);
  if(z.households)bits.push(`${Number(z.households).toLocaleString('ko-KR')}세대`);
  if(z.implementer)bits.push(`시행 ${z.implementer}`);
  const area=areaText(z.areaM2);if(area)bits.push(area);
  if(z.noticeDate)bits.push(`지정 ${z.noticeDate}`);
  return bits.length?`<small>${esc(bits.join(' · '))}</small>`:'';
}
// 이 필지가 포함(또는 일부 걸침)된 도시계획사업을 지구단위계획처럼 안내한다.
function renderIncludedProjects(data){
  const zones=(data&&data.redevelop&&Array.isArray(data.redevelop.zones))?data.redevelop.zones:[];
  if(!zones.length)return '';
  const items=[];
  for(const z of zones.filter(z=>z.contained).slice(0,3)){
    const kind=[z.categoryLabel,z.categoryGroup].filter(Boolean).join(' · ');
    items.push(`<li><span class="context-dot"></span><div><p>이 필지는 <b>${esc(z.name)}</b>${kind?` (${esc(kind)})`:''}에 포함되어 있어요.</p>${projectMeta(z)}</div></li>`);
  }
  for(const z of zones.filter(z=>!z.contained).slice(0,2)){
    items.push(`<li><span class="context-dot"></span><div><p>필지 일부가 <b>${esc(z.name)}</b> 사업 경계에 걸쳐 있어요.</p>${projectMeta(z)}</div></li>`);
  }
  return items.length?`<ul class="context-facts context-projects">${items.join('')}</ul>`:'';
}
// 토지이용계획확인서 항목을 버튼 카드로 열고 닫는다.
function renderLandUseCard(data){
  const items=(data&&data.landUse&&Array.isArray(data.landUse.items))?data.landUse.items:[];
  return `<div class="site-inline-toggle"><button class="outline" type="button" data-site="landuse-toggle" aria-expanded="false">토지이용계획 보기${items.length?` <small>${items.length}건</small>`:''}</button><div class="site-inline-panel" hidden>${renderLandUse(data?data.landUse:null)}</div></div>`;
}
export const selectionKey=features=>features.map(f=>f.id).sort().join(',');
const numPos=v=>{const n=Number(v);return Number.isFinite(n)&&n>0?n:null;};
const firstPos=(...vals)=>{for(const v of vals){const n=numPos(v);if(n!==null)return n;}return null;};
const normZone=v=>String(v??'').replace(/\s+/g,'').replace(/\((?:7|12)층(?:이하)?\)$/,'');
const farOfRow=r=>firstPos(r?.farAllowed,r?.allowed,r?.farStandard,r?.standard,r?.farUpper,r?.upper,r?.farBasic);
const bcrOfRow=r=>firstPos(r?.bcr);
const heightOfRow=r=>firstPos(r?.heightM);
const floorsOfRow=r=>firstPos(r?.floors);
const SOURCE_LABEL={parcel:'이 필지 지구단위계획',zone:'지구단위계획 용도지역 기준',plan:'지구단위계획 구역 기준',legal:'용도지역 법정 일반기준',mixed:'선택 필지 기준'};
export function siteLimitSourceLabel(source){return SOURCE_LABEL[source]||'저장된 기준';}
function limitsOfContext(data) {
  const empty={ready:false,far:null,bcr:null,heightM:null,floors:null,farSource:null,bcrSource:null,heightSource:null,floorSource:null};
  if(!data||!['ready','partial'].includes(data.status))return empty;
  const dp=data.districtParcel,baseline=data.baseline||{};
  const parcels=Array.isArray(dp?.parcels)?dp.parcels:[];
  const zones=Array.isArray(dp?.zones)?dp.zones:[];
  const legalZone=normZone(baseline.zone||dp?.legal?.zone||baseline.originalZone||dp?.legal?.originalZone);
  const matchedZones=legalZone?zones.filter(r=>{const z=normZone(r?.zoneName||r?.zoneCode);return !!z&&(z===legalZone||z.includes(legalZone)||legalZone.includes(z));}):[];
  const planZone=(data.zones||[]).find(z=>z&&z.id==='district-plan');
  const planRows=(planZone?.items||[]).flatMap(p=>Array.isArray(p?.far)?p.far:[]);
  const tiers=[{rows:parcels,source:'parcel'},{rows:matchedZones,source:'zone'},{rows:planRows,source:'plan'}];
  const pick=getter=>{
    for(const tier of tiers){
      const vals=tier.rows.map(getter).filter(v=>v!==null);
      if(vals.length)return {value:Math.min(...vals),source:tier.source};
    }
    return {value:null,source:null};
  };
  const farPick=pick(farOfRow),bcrPick=pick(bcrOfRow),heightPick=pick(heightOfRow),floorPick=pick(floorsOfRow);
  const baseFar=numPos(baseline.far),baseBcr=numPos(baseline.bcr);
  const far=farPick.value??baseFar,bcr=bcrPick.value??baseBcr;
  return {ready:true,far,bcr,heightM:heightPick.value,floors:floorPick.value,
    farSource:farPick.value!==null?farPick.source:(baseFar!==null?'legal':null),
    bcrSource:bcrPick.value!==null?bcrPick.source:(baseBcr!==null?'legal':null),
    heightSource:heightPick.value!==null?heightPick.source:null,
    floorSource:floorPick.value!==null?floorPick.source:null};
}
function combineField(per,field,sourceField){
  if(!per.length||!per.every(p=>p[field]!==null))return {value:null,source:null};
  const set=new Set(per.map(p=>p[sourceField]));
  return {value:Math.min(...per.map(p=>p[field])),source:set.size===1?per[0][sourceField]:(sourceField? 'mixed':null)};
}
export function selectedSiteLimits(features,contexts) {
  const list=Array.isArray(features)?features:[];
  const empty={far:null,bcr:null,heightM:null,floors:null,farSource:null,bcrSource:null,heightSource:null,floorSource:null};
  if(!list.length)return empty;
  const per=list.map(f=>limitsOfContext(contexts.get(f.id)));
  if(!per.every(p=>p.ready))return empty;
  const far=combineField(per,'far','farSource'),bcr=combineField(per,'bcr','bcrSource'),
    height=combineField(per,'heightM','heightSource'),floors=combineField(per,'floors','floorSource');
  return {far:far.value,bcr:bcr.value,heightM:height.value,floors:floors.value,
    farSource:far.source,bcrSource:bcr.source,heightSource:height.source,floorSource:floors.source};
}
export function commonSiteRatios(features,contexts) {
  const limits=selectedSiteLimits(features,contexts);
  return {far:limits.far,bcr:limits.bcr};
}
export function syncSiteRatios(draft,features,contexts) {
  const key=selectionKey(features);
  if(draft.ratioSelectionKey!==key){draft.ratioSelectionKey=key;draft.ratioManual={};draft.fields.far='';draft.fields.bcr='';draft.fields.height='';}
  const limits=selectedSiteLimits(features,contexts);
  if(!draft.ratioManual?.far)draft.fields.far=limits.far===null?'':String(limits.far);
  if(!draft.ratioManual?.bcr)draft.fields.bcr=limits.bcr===null?'':String(limits.bcr);
  if(!draft.ratioManual?.height)draft.fields.height=limits.heightM===null?'':String(limits.heightM);
  draft.siteLimits=limits;
  return limits;
}
export function renderSiteContext(feature,data) {
  if(!data)return `<article class="site-context-parcel"><h3>${esc(feature.properties.address)}</h3><p class="case-note">필지 정보를 불러오고 있어요.</p></article>`;
  if(!['ready','partial'].includes(data.status))return `<article class="site-context-parcel"><h3>${esc(feature.properties.address)}</h3><p class="case-note">필지 정보를 불러오지 못했어요.</p><button class="outline" data-site="retry-context">다시 불러오기</button></article>`;
  const b=data.baseline,reason=b?.state||'',name=b?.zone||b?.originalZone;
  const lim=limitsOfContext(data);
  const applied=[lim.far!==null?`용적률 ${lim.far}%`:null,lim.bcr!==null?`건폐율 ${lim.bcr}%`:null,lim.heightM!==null?`높이제한 ${lim.heightM}m`:null,lim.floors!==null?`${lim.floors}층`:null].filter(Boolean);
  const appliedSources=[...new Set([lim.farSource,lim.bcrSource,lim.heightSource].filter(Boolean))].map(siteLimitSourceLabel);
  return `<article class="site-context-parcel"><h3>${esc(feature.properties.address)}</h3>
    <div class="site-zone-label">${esc(name||'용도지역 확인 필요')}${b?.downtown?'<span>서울도심</span>':''}</div>
    <dl class="site-ratio-pair"><div><dt>용적률 일반기준</dt><dd>${b?.far>0?esc(b.far)+'%':'확인 필요'}</dd></div><div><dt>건폐율 일반기준</dt><dd>${b?.bcr>0?esc(b.bcr)+'%':'확인 필요'}</dd></div></dl>
    ${applied.length?`<p class="case-note site-applied-limits">신축검토 3D 적용 기준: ${esc(applied.join(' · '))}${appliedSources.length?` <small>(${esc(appliedSources.join(' · '))})</small>`:''}</p>`:''}
    ${reason.includes('복수용도지역')?'<p class="case-note">여러 용도지역에 걸쳐 있어 비율을 확인해야 해요.</p>':reason.includes('도심경계')?'<p class="case-note">서울도심 경계에 걸친 필지예요.</p>':''}
    ${renderInlineContext(data)}${renderIncludedProjects(data)}${renderLandUseCard(data)}${data.status==='partial'?'<button class="outline" data-site="retry-context">누락 자료 다시 불러오기</button>':''}</article>`;
}
