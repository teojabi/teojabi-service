import { apiFetch } from './api-client.mjs';
import {resumeSignup} from './signup.mjs';
import { member,openMember,openLogin,previewMember,promptEmailIfMissing } from './member.mjs';
import { ASSISTANT_ROBOT } from './assistant-icon.mjs';
import { createSiteDraft } from './site-inputs.mjs';
import { DISTRICTS, toWon } from './policy.mjs';
import { PURPOSES, purposeLabel, parseAreaRange, normalizeAuction } from './search-options.mjs';
import { criteriaFields, readCriteriaFields, areaHelp, rentCriteriaFields, readRentCriteriaFields, rentAreaHelp } from './criteria-ui.mjs';

import {readMemberSearch,writeMemberSearch} from './recent-search.mjs';
import {getCondition,setCondition} from './condition-store.mjs';
import {BUILD_DEFAULTS,buildCriteriaFields,buildConditionLabels,validateBuildCriteria} from './build-criteria.mjs';
import {openNotifications,scheduleNotificationBadge,refreshNotificationBadge} from './notifications.mjs';
import {logEvent} from './events.mjs';
// 회원 전용 API가 401을 돌려주면 한 번만 로그인 창을 띄운다.
let authPromptTimer = 0;
window.addEventListener('teojabi-auth-required', () => {
  if (member.status === 'ready') return;
  clearTimeout(authPromptTimer);
  authPromptTimer = setTimeout(() => openLogin(), 120);
});
const app = document.querySelector('#app');
const emptyAuction=()=>({enabled:false,source:'both',dealType:'',saleKind:'',failMax:'',usages:[],maxPriceEok:'',maxBidRate:''});
const emptyDraft=()=>({tradeType:'sale',budgetEok:'',districts:[],neighborhoods:[],purpose:null,minArea:'',maxArea:'',areaUnit:'pyeong',zones:[],auction:emptyAuction(),dealType:'',maxDeposit:'',maxMonthly:'',rentSort:'deposit',rentQuery:'',...BUILD_DEFAULTS});
const state = { screen: 'home', siteDraft:null, parcelSearch:null, restoreParcel:false, draft: emptyDraft(), applied: null, editing: false, conditionKey:'primary', pane: 'list', alertIds:null, activity:null, activityError:false, search:null, neighborhoodsOpen:false };
let pendingInitialSource=null;
// '내 조건'은 단일 저장소(condition-store)가 원본이다. state.applied는 그 저장소를 읽고 쓴다.
Object.defineProperty(state,'applied',{get:getCondition,set:setCondition,enumerable:true,configurable:true});
// 서비스별 고유 URL(/auction, /onbid, /new-build)을 SPA 화면으로 연결한다.
const pathKey=()=>((location.pathname.replace(/\/+$/,'').split('/').pop())||'').replace(/\.html$/,'');
function screenTitle(screen){
  const key=pathKey();
  if(screen==='home')return '터잡이 | 서울 건물·토지 매물, 경매·공매 신축분석';
  if(screen==='results'){
    if(key==='auction')return '서울 건물·토지 경매와 신축분석 | 터잡이';
    if(key==='onbid')return '서울 건물·토지 공매와 신축분석 | 터잡이';
    if(key==='search'||key==='gallery')return '서울 상업용 건물·토지 매물 찾기 | 터잡이';
    return '조건에 맞는 매물 찾기 | 터잡이';
  }
  if(screen==='analyze')return '건물·토지 신축 가능성 분석 | 터잡이';
  return ({trade:'거래 유형 선택 | 터잡이','auction-choice':'경매·공매 포함 선택 | 터잡이',purpose:'건물 찾는 목적 | 터잡이','build-use':'개발 용도·부지 조건 | 터잡이',budget:'매입 예산 선택 | 터잡이',region:state.draft.tradeType==='rent'?'임대 조건 선택 | 터잡이':'관심 지역 선택 | 터잡이'})[screen] || '터잡이';
}
const appliedAuctionDraft=auction=>auction?{enabled:auction.enabled===true,source:auction.source||'both',dealType:auction.dealType||'',saleKind:auction.saleKind||'',failMax:auction.failMax??'',usages:Array.isArray(auction.usages)?[...auction.usages]:[],maxPriceEok:auction.maxPriceWon?String(auction.maxPriceWon/1e8):'',maxBidRate:auction.maxBidRate??''}:emptyAuction();
const appliedDraft=()=>state.applied?{...emptyDraft(),...state.applied,budgetEok:state.applied.budgetWon?String(state.applied.budgetWon/1e8):'',districts:[...state.applied.districts],zones:[...state.applied.zones],auction:appliedAuctionDraft(state.applied.auction),tradeType:state.applied.tradeType==='rent'?'rent':'sale',dealType:state.applied.dealType||'',maxDeposit:state.applied.maxDeposit??(state.applied.maxDepositWon?String(state.applied.maxDepositWon/10000):''),maxMonthly:state.applied.maxMonthly??(state.applied.maxMonthlyRentWon?String(state.applied.maxMonthlyRentWon/10000):''),rentSort:state.applied.rentSort||state.applied.sort||'deposit',rentQuery:state.applied.rentQuery||''}:emptyDraft();
let disposeExplorer;
let renderVersion=0;
let explorerModulePromise;
let siteModulePromise;
const loadExplorer=()=>explorerModulePromise??=import('./explore.mjs');
const loadSiteReview=()=>siteModulePromise??=import('./site-view.mjs?v=20261223-tone-mid-1');
const arrow = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M4 12h15M13 6l6 6-6 6"/></svg>';
const mapIcon = '<svg viewBox="0 0 48 48" aria-hidden="true"><path d="m5 12 12-5 14 5 12-5v29l-12 5-14-5-12 5V12Z"/><path d="M17 7v29M31 12v29"/><circle cx="24" cy="23" r="5"/></svg>';
const buildingArt = '<svg class="entry-art" viewBox="0 0 240 270" aria-hidden="true"><defs><linearGradient id="entryBuildingFade" x1="0" y1="0" x2="0" y2="1"><stop offset="0.8" stop-color="#fff"/><stop offset="1" stop-color="#000"/></linearGradient><mask id="entryBuildingMask"><rect x="0" y="0" width="240" height="270" style="fill:url(#entryBuildingFade)"/></mask></defs><g mask="url(#entryBuildingMask)"><path d="M150 246 L150 34 L62 96.2 L62 249.8M150 246 L150 34 L218 88.9 L218 249.4M75.2 236.3 L101.6 233.7 L101.6 220.2 L75.2 224.1 ZM75.2 216.8 L101.6 212.1 L101.6 198.6 L75.2 204.6 ZM75.2 197.3 L101.6 190.5 L101.6 177 L75.2 185.1 ZM75.2 177.8 L101.6 168.9 L101.6 155.5 L75.2 165.6 ZM75.2 158.3 L101.6 147.4 L101.6 133.9 L75.2 146.1 ZM75.2 138.8 L101.6 125.8 L101.6 112.3 L75.2 126.6 ZM75.2 119.3 L101.6 104.2 L101.6 90.7 L75.2 107.1 ZM110.4 232.9 L136.8 230.3 L136.8 215.1 L110.4 218.9 ZM110.4 210.6 L136.8 205.9 L136.8 190.7 L110.4 196.6 ZM110.4 188.3 L136.8 181.5 L136.8 166.3 L110.4 174.4 ZM110.4 166 L136.8 157.1 L136.8 141.9 L110.4 152.1 ZM110.4 143.7 L136.8 132.8 L136.8 117.5 L110.4 129.8 ZM110.4 121.4 L136.8 108.4 L136.8 93.1 L110.4 107.5 ZM110.4 99.1 L136.8 84 L136.8 68.7 L110.4 85.2 ZM160.2 230.2 L180.6 232.4 L180.6 218.3 L160.2 214.8 ZM160.2 205.7 L180.6 209.8 L180.6 195.6 L160.2 190.3 ZM160.2 181.1 L180.6 187.1 L180.6 172.9 L160.2 165.8 ZM160.2 156.6 L180.6 164.4 L180.6 150.3 L160.2 141.3 ZM160.2 132.1 L180.6 141.8 L180.6 127.6 L160.2 116.8 ZM160.2 107.6 L180.6 119.1 L180.6 105 L160.2 92.3 ZM160.2 83.1 L180.6 96.5 L180.6 82.3 L160.2 67.8 ZM187.4 233.2 L207.8 235.4 L207.8 222.8 L187.4 219.4 ZM187.4 211.1 L207.8 215.2 L207.8 202.6 L187.4 197.4 ZM187.4 189.1 L207.8 195.1 L207.8 182.4 L187.4 175.3 ZM187.4 167 L207.8 174.9 L207.8 162.2 L187.4 153.3 ZM187.4 145 L207.8 154.7 L207.8 142.1 L187.4 131.2 ZM187.4 123 L207.8 134.5 L207.8 121.9 L187.4 109.2 ZM187.4 100.9 L207.8 114.3 L207.8 101.7 L187.4 87.1 Z"/></g></svg>';
const parcelArt = '<svg class="entry-art" viewBox="0 0 220 245" aria-hidden="true"><path d="M108 212 L204 164 L108 116 L12 164 ZM140 196 L44 148M76 196 L172 148M172 180 L76 132M44 180 L140 132M108 180 L140 164 L108 148 L76 164 ZM108 118 L132 130 L108 142 L84 130 ZM132 130 L132 164 L108 176 L108 142 ZM84 130 L84 164 L108 176 L108 142 ZM150 128 l10 11 l22 -26"/></svg>';
const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
const budgetWon = () => toWon(state.draft.budgetEok, 'EOK');
const validBudget = () => { const value = budgetWon(); return value !== null && value > 0; };
const locationText = districts => districts.length ? districts.join(' · ') : '전체 지역';
// 동까지 선택했으면 "구 동" 형태로 보여준다.
const areaText = draft => {
  const chosen = draft.neighborhoods||[], index = neighborhoodIndex||{};
  const labels = draft.districts.map(d => { const ns = chosen.filter(n => (index[d]||[]).includes(n)); return ns.length ? `${d} ${ns.join('·')}` : d; });
  const extra = chosen.filter(n => !draft.districts.some(d => (index[d]||[]).includes(n)));
  return [...labels, ...extra].join(' · ') || '전체 지역';
};
// 구별 동 목록은 카탈로그에서 한 번만 받아온다.
let neighborhoodIndex=null, neighborhoodRequested=false;
async function ensureNeighborhoods(){
  if(neighborhoodIndex||neighborhoodRequested)return;
  neighborhoodRequested=true;
  try {
    const response=await apiFetch('/api/neighborhoods');
    const data=await response.json();
    if(response.ok&&data?.status==='ready'&&data.districts)neighborhoodIndex=data.districts;
  } catch {}
  if(state.screen==='region')render(false);
}
const parseGuDong = text => {
  const tokens=String(text||'').trim().split(/\s+/).filter(Boolean);
  const district=tokens.find(t=>DISTRICTS.includes(t))||null;
  const neighborhood=tokens.find(t=>/(동|가)$/.test(t)&&t.length<=8)||null;
  return {district,neighborhood};
};
function neighborhoodsSection(){
  const selected=state.draft.districts||[], chosen=state.draft.neighborhoods||[], index=neighborhoodIndex||{};
  const groups=selected.map(d=>[d,index[d]||[]]).filter(([,list])=>list.length);
  const open=Boolean(state.neighborhoodsOpen);
  const total=groups.reduce((n,[,list])=>n+list.length,0);
  const toggle=total?`<button type="button" class="outline neighborhood-toggle" data-action="toggle-neighborhoods" aria-expanded="${open}">${open?'동 목록 접기':'동 목록 펼치기'} (${total}개)</button>`:'';
  const buttons=open
    ? groups.map(([d,list])=>`<div class="neighborhood-group"><span>${escape(d)}</span><div class="districts" role="group" aria-label="${escape(d)} 동 선택">${list.map(n=>`<button type="button" data-action="neighborhood" data-value="${escape(n)}" aria-pressed="${chosen.includes(n)}">${escape(n)}</button>`).join('')}</div></div>`).join('')
    : '';
  const hint=selected.length?(total?'':'<p class="criteria-help">동 목록을 불러오는 중이에요.</p>'):'<p class="criteria-help">자치구를 선택하면 그 구의 동을 고를 수 있어요.</p>';
  const all=selected.length?[...new Set(selected.flatMap(d=>index[d]||[]))]:[...new Set(Object.values(index).flat())];
  const chips=chosen.length?`<div class="chosen-neighborhoods"><span>선택한 동</span>${chosen.map(n=>`<button type="button" data-action="neighborhood" data-value="${escape(n)}" aria-pressed="true">${escape(n)} ✕</button>`).join('')}</div>`:'';
  return `<div class="neighborhood-block"><p class="criteria-help">같은 구 안에서 동까지 좁힐 수 있어요. 여러 개 선택하거나 직접 입력할 수 있어요.</p>${hint}${toggle}${buttons}${chips}<label class="input-label" for="neighborhood-input">동 이름 직접 입력 <small>예: 마포구 성산동</small></label><div class="amount-wrap"><input id="neighborhood-input" name="neighborhoodInput" type="text" list="neighborhood-list" placeholder="마포구 성산동" autocomplete="off"><span>Enter 추가</span></div><datalist id="neighborhood-list">${all.map(n=>`<option value="${escape(n)}"></option>`).join('')}</datalist></div>`;
}
const back = (action, label = '이전으로') => `<button class="back" data-action="${action}"><span aria-hidden="true">←</span> ${label}</button>`;
const progress = step => {
  if(state.draft.tradeType==='rent'){
    const total=2,current=step==='region'?2:1;
    return `<div class="progress-row"><span>임대 매물 찾기 <b>${current}</b> / ${total}</span><div class="progress" aria-label="${total}단계 중 ${current}단계">${Array.from({length:total},(_,i)=>`<span class="${current>=i+1?'on':''}"></span>`).join('')}</div></div>`;
  }
  const building=state.draft.purpose==='new-build',total=building?4:3,current=step==='build-use'?2:step+(building&&step>1?1:0);
  return `<div class="progress-row"><span>건물 찾기 <b>${current}</b> / ${total}</span><div class="progress" aria-label="${total}단계 중 ${current}단계">${Array.from({length:total},(_,i)=>`<span class="${current>=i+1?'on':''}"></span>`).join('')}</div></div>`;
};
const mapPlaceholder = text => `<div class="map-placeholder"><div class="map-label"><i></i> MAP VIEW · 지도 연결 전</div><div class="map-message">${mapIcon}<h2>${text}</h2><p>실제 지도와 필지 데이터가 연결되면<br>이곳에서 위치를 살펴볼 수 있어요.</p></div></div>`;

function activity() {
  const data=state.activity,items=data?.items||['건축물대장','실거래','경매·공매'].map(label=>({label,value:null}));
  const compact=n=>n>=10000?`${(n/10000).toLocaleString('ko-KR',{maximumFractionDigits:1})}만`:n.toLocaleString('ko-KR');
  const dateLabel=value=>{const d=new Date(value);return value&&Number.isFinite(d.getTime())?new Intl.DateTimeFormat('ko-KR',{timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit'}).format(d).replace(/\. /g,'.').replace(/\.$/,'')+' 업데이트':'업데이트일 미확인';};
  return `<div class="inventory-strip" aria-label="보유 자료 현황">${items.map(item=>`<span title="${escape(item.note||'')} · ${item.value==null?'미확인':Number(item.value).toLocaleString('ko-KR')+(item.unit||'건')}${data?.observedAt?' · '+new Date(data.observedAt).toLocaleDateString('ko-KR')+' 조회 기준':''}"><span>${escape(item.label)}</span><strong>${item.value==null?'확인 중':compact(item.value)+(item.unit||'건')}</strong><small class="inventory-date">${dateLabel(item.updatedAt)}</small></span>`).join('')}</div>`;
}

window.addEventListener('teojabi-open-saved',event=>{
  const {kind,key,payload:p}=event.detail;
  if(kind==='favorite'||kind==='feedback'){state.screen='results';history.pushState(null,'','#listing='+encodeURIComponent(key));}
  if(kind==='condition'){state.conditionKey='primary';state.applied={...p,areaUnit:'m2',minArea:p.minAreaM2==null?'':String(p.minAreaM2),maxArea:p.maxAreaM2==null?'':String(p.maxAreaM2)};state.screen='results';history.replaceState(null,'',location.pathname);}
  if(kind==='analysis'){state.siteDraft={...createSiteDraft(),restore:{pnus:p.pnus,fields:p.fields},memo:p.memo,name:p.name};state.screen='analyze';history.replaceState(null,'',location.pathname);}
  render();
});
window.addEventListener('teojabi-edit-condition',event=>{
  const detail=event.detail||{},p=detail.payload||null;
  state.conditionKey='primary';
  if(p&&Object.keys(p).length){
    state.applied={...p,areaUnit:'m2',minArea:p.minAreaM2==null?'':String(p.minAreaM2),maxArea:p.maxAreaM2==null?'':String(p.maxAreaM2)};
    state.draft=appliedDraft();
    state.editing=true;
    state.screen='trade';
  }else{
    state.applied=null;
    state.draft=emptyDraft();
    state.editing=false;
    state.screen='trade';
  }
  history.replaceState(null,'',location.pathname);
  render();
});
window.addEventListener('teojabi-open-favorites',()=>{
  state.screen='results';
  history.replaceState(null,'',location.pathname+'#favorites');
  render();
});
// 알림에서 '목록으로 보기/지도에서 보기/내 조건으로 보기' 로 결과 화면을 연다.
window.addEventListener('teojabi-open-results',event=>{
  const detail=event.detail||{};
  state.pane=detail.pane==='map'?'map':'list';
  state.alertIds=Array.isArray(detail.ids)&&detail.ids.length?detail.ids:null;
  state.screen='results';
  history.replaceState(null,'',location.pathname+'#search');
  render();
});
// AI 비서에서 찾은 조건을 '내 조건'으로 저장한다(계속 찾기·알림 대상).
window.addEventListener('teojabi-save-condition',event=>{
  const p=event.detail&&event.detail.payload;
  if(!p||!Object.keys(p).length)return;
  state.applied={...p,areaUnit:'m2',minArea:p.minAreaM2==null?'':String(p.minAreaM2),maxArea:p.maxAreaM2==null?'':String(p.maxAreaM2)};
  rememberSearch(state.applied);
});
let enteredMember=null;
let completedThisVisit=false;
function rememberSearch(next){
  // 비회원(미리보기 포함)은 검색 조건을 저장하지 않는다. 로그인한 회원만 계정에 보관한다.
  if(member.status!=='ready'||member.base==='preview')return false;
  const payload=next.name?next:{...next,name:'내 조건'};
  writeMemberSearch(member.user,payload);
  member.save('condition','primary',payload).catch(()=>{});
  return true;
}
function updateMemberButton(){
  const ready=member.status==='ready';
  // 비회원에게는 알림·내 보관함 버튼을 숨긴다(로그인 후 표시).
  for(const el of document.querySelectorAll('#notif-button, .header-actions [data-action="saved"]')) el.hidden=!ready;
  const button=document.querySelector('#member-login');
  if(!button)return;
  button.hidden=ready;
  button.textContent='로그인·회원가입';
  button.setAttribute('aria-label','로그인 및 회원가입');
  let adminLink=document.querySelector('#member-admin-link');
  if(ready&&member.user?.role==='ADMIN') {
    if(!adminLink){/* admin page removed */}
  }else adminLink?.remove();
}
member.addEventListener('change',()=>{
  updateMemberButton();
  scheduleNotificationBadge();
  // 이메일이 없으면 알림을 못 받으니, 로그인 후 한 번 이메일 등록을 안내한다.
  promptEmailIfMissing();
  if(member.status!=='ready'||!member.user?.id||enteredMember===member.user.id)return;
  enteredMember=member.user.id;
  if(completedThisVisit&&state.applied){rememberSearch(state.applied);return;}
  // 비회원 때 만든 조건이 있고 계정에 저장된 조건이 없으면 계정으로 옮긴다(알림 대상 포함).
  if(state.applied&&!member.items.some(i=>i.kind==='condition')){rememberSearch(state.applied);return;}
  const saved=readMemberSearch(member.user,member.items);
  if(!saved)return;
  // 세션 저장소가 비어 있으면(새 탭 등) 저장된 조건을 작업 조건으로 복원한다(어느 화면이든).
  if(!state.applied)state.applied=saved;
  if(state.screen!=='home'||location.hash)return;
  state.applied=saved;state.screen='results';
  history.replaceState(null,'',location.pathname+'#search');render(false);
});
updateMemberButton();
scheduleNotificationBadge();
member.refresh();
resumeSignup(member);
let assistantPayload=null,assistantOpenId=null;
// AI 비서(약 41KB)는 홈 초기 로드에서 제외하고, 처음 열거나 물어볼 때 지연 로딩한다.
let assistantControls=null,assistantModulePromise=null;
function ensureAssistant(){
  if(assistantControls)return Promise.resolve(assistantControls);
  assistantModulePromise??=import('./assistant.mjs');
  return assistantModulePromise.then(module=>{
    assistantControls??=module.mountAssistant({onResults:(data,openId)=>{assistantPayload=data;assistantOpenId=openId||null;state.screen='results';history.replaceState(null,'',location.pathname+(openId?'#listing='+encodeURIComponent(openId):'#assistant'));render();},onAnalyze:listing=>{if(state.siteDraft?.listingId!==listing.id)state.siteDraft=createSiteDraft(listing);state.screen='analyze';history.replaceState(null,'',location.pathname);render();}});
    return assistantControls;
  });
}
window.addEventListener('teojabi-ask',event=>{const message=String(event.detail||'').trim();if(message)ensureAssistant().then(controls=>controls.ask(message));});
// AI 비서 버튼은 홈에서는 숨기고, 건물 찾기·신축 검토·경매(결과) 화면에서는 항상 보이게 한다.
// (홈 초기 로드는 가볍게 유지하려고 비서 모듈은 그 화면에 들어갈 때만 지연 로딩한다)
function syncAssistant(){
  const show=state.screen==='results'||state.screen==='analyze';
  document.body.classList.toggle('assistant-off',!show);
  if(show)ensureAssistant().catch(()=>{});
  else assistantControls?.close?.();
}
function home() {
  return `<section class="home"><div class="intro"><div><span class="eyebrow">YOUR NEXT PLACE, TEOJABI · FOR HUMANS &amp; AI AGENTS</span><h1>사람과 AI가 같이 쓰는<br>서울 부동산 데이터</h1></div><div class="intro-brand"><span class="home-symbol" role="img" aria-label="터잡이 로고마크"></span><p class="lead">매물 검색부터 신축 검토, 경매 분석까지.<br>API 키 하나면 뮤즈·피클에 바로 붙습니다.</p></div></div>
    <button type="button" class="assistant-banner" data-action="assistant" aria-label="AI 터잡이 비서 열기"><span class="assistant-banner-icon" aria-hidden="true">${ASSISTANT_ROBOT}</span><span class="assistant-banner-main"><span class="assistant-banner-text"><b>AI와 함께 맞춤 설정하고<br>매물을 찾아보세요.</b></span><span class="assistant-banner-cta">시작하기 <span class="circle">${arrow}</span></span></span><small class="assistant-banner-desc">"종로구 상업지역 100억 이하 도로 6m" 처럼 편하게 물어보세요.</small></button>
    <section class="activity-section" id="market-activity" aria-label="보유 자료 현황" aria-live="polite">${activity()}</section>
    <div class="entry-grid"><button class="entry entry-primary" data-action="find"><span class="entry-tag">FIND YOUR PROPERTY</span><h2>마음에 드는<br>매물을 찾고 싶어요.</h2><p>매매·임대 중 원하는 거래 유형과 조건을 알려주세요.<br>경매·공매 물건을 함께 찾아드립니다.</p><span class="entry-cta">매물 찾기 시작 <span class="circle">${arrow}</span></span>${buildingArt}</button>
    <button class="entry entry-secondary" data-action="analyze"><span class="entry-tag">UNDERSTAND YOUR PLACE</span><h2>건물과 토지를<br>살펴보고 싶어요.</h2><p>신축할 필지의 현황과 확인할 자료를 함께 봐요.<br>지구단위계획구역이면 기준 용적률·건폐율·높이 제한까지 함께 확인해요.</p><span class="entry-cta">신축 검토 시작 <span class="circle">${arrow}</span></span>${parcelArt}</button></div>
    <div class="home-browse"><p class="home-note"><span>i</span>확인된 정보로 살펴보고, 확인이 필요한 부분은 구분해 알려드려요.</p><button class="outline" data-action="preview-member">내 보관함 미리보기</button></div>
    <section class="home-agent" aria-labelledby="home-agent-title">
      <span class="eyebrow">FOR AI AGENTS</span>
      <h2 id="home-agent-title">AI 에이전트가 직접 호출하는<br>서울 부동산 데이터</h2>
      <p>매물·경매·공매·필지·주변 거래·상권 데이터를 MCP와 REST API로 연결하세요. 에이전트가 근거 데이터를 직접 조회하고 검토할 수 있습니다.</p>
      <ul class="home-about-list">
        <li><b>매물 검색</b> 자치구·예산·면적·용도·용도지역·도로폭 조건 검색. 주소·PNU·원 단위 가격 포함.</li>
        <li><b>경매·공매</b> 법원경매·온비드 공매의 목록과 권리·비고·임대차·등기·점유·결과 이력.</li>
        <li><b>필지·계획</b> 공부 요약과 용도지역·도로폭, 지구단위계획 필지값 및 근거 URL.</li>
        <li><b>주변 환경</b> 주변 거래 참고 사례와 상권 매출·유동인구·점포 데이터.</li>
        <li><b>투명한 응답</b> source·retrieved_at·freshness_status·verification_required·disclaimer 포함.</li>
      </ul>
      <div class="home-agent-actions"><a class="primary-button" href="./agent.html">에이전트 API 무료로 시작</a><a class="outline" href="./agent.html#tools">제공 도구 보기</a></div>
      <p class="home-agent-note">베타 기간에는 가입 후 모든 에이전트 도구를 무료로 이용할 수 있습니다. 외부 출처 데이터는 source와 retrieved_at으로 구분해 제공합니다.</p>
    </section>
    ${homeAbout()}</section>`;
}

function homeAbout() {
  return `<section class="home-about" aria-labelledby="home-about-title"><h2 id="home-about-title">터잡이는 어떤 서비스인가요?</h2>
    <p>터잡이는 서울의 건물·토지 매물과 공공·외부 출처 데이터를 결합해 제공하는 부동산 데이터 플랫폼입니다. 웹 서비스와 별개로, 가입한 사용자의 AI 에이전트가 MCP 또는 REST API로 데이터를 조회할 수 있습니다.</p>
    <ul class="home-about-list">
      <li><b>찾기</b> 조건에 맞는 일반매물·경매·공매를 지도와 목록으로 함께 봐요.</li>
      <li><b>비교</b> 주변 실거래와 대지면적·연면적을 나란히 비교해요.</li>
      <li><b>검토</b> 용도지역·용적률·건폐율·높이 등 건축 조건을 살펴봐요.</li>
      <li><b>알림</b> 조건을 저장하면 새 매물과 임박한 경매·공매를 알려드려요.</li>
      <li><b>연결</b> AI 에이전트가 MCP·API로 매물·경매·공매·필지·상권 데이터를 직접 조회해요.</li>
    </ul>
    <p>서비스 정의와 데이터·분석 기준은 <a href="./about">터잡이 소개</a>, 에이전트 연동은 <a href="./agent.html">에이전트 API</a>에서 확인할 수 있어요.</p></section>`;
}

function trade() {
  return `<section class="wizard">${back(state.editing?'cancel-edit':'home',state.editing?'조건 변경 취소':'처음으로')}<h1>매매와 임대 중<br>어떤 매물을 찾으세요?</h1><p class="subline">원하는 거래 유형을 먼저 선택해 주세요.<br>매매는 예산과 개발 조건을, 임대는 전세·월세 조건을 이어서 설정해요.</p><div class="purpose-grid trade-grid" role="group" aria-label="거래 유형 선택"><button class="purpose-choice" data-action="choose-trade" data-value="sale" aria-pressed="${state.draft.tradeType!=='rent'}"><span class="purpose-number">01</span><b>매매</b><span>건물·토지를 사고 싶어요.<br>목적·예산·지역 조건으로 찾아요.</span></button><button class="purpose-choice" data-action="choose-trade" data-value="rent" aria-pressed="${state.draft.tradeType==='rent'}"><span class="purpose-number">02</span><b>임대</b><span>전세·월세 매물을 찾고 싶어요.<br>지역·보증금·월세 조건으로 찾아요.</span></button></div><p class="wizard-foot">언제든 결과 화면에서 거래 유형을 바꿀 수 있어요.</p></section>`;
}

function auctionChoice() {
  const enabled = state.draft.auction?.enabled === true;
  return `<section class="wizard">${back(state.editing?'cancel-edit':'back-trade',state.editing?'조건 변경 취소':'매매·임대 선택으로')}<h1>경매·공매 물건도<br>함께 볼까요?</h1><p class="subline">법원경매·온비드 공매 물건을 같은 지역 조건으로 함께 찾을 수 있어요.<br>선택은 다음 단계에서도 바꿀 수 있어요.</p><div class="purpose-grid" role="group" aria-label="경매·공매 포함 여부"><button class="purpose-choice" type="button" data-action="choose-auction" data-value="yes" aria-pressed="${enabled}"><span class="purpose-number">01</span><b>경매·공매도 함께 보기</b><span>일반 매매 매물과 경매·공매 물건을 함께 찾아요.</span></button><button class="purpose-choice" type="button" data-action="choose-auction" data-value="no" aria-pressed="${!enabled}"><span class="purpose-number">02</span><b>매매 매물만 보기</b><span>일반 매매 매물만 찾아요.</span></button></div><p class="wizard-foot">경매·공매는 매매 검색에만 함께 표시돼요.</p></section>`;
}

function purpose() {
  return `<section class="wizard">${back(state.editing?'cancel-edit':'back-auction',state.editing?'조건 변경 취소':'경매·공매 선택으로')}${progress(1)}<h1>어떤 건물을<br>찾으세요?</h1><p class="subline">건물을 찾는 목적을 알려주세요.<br>목적에 맞춰 확인할 내용을 함께 안내해 드려요.</p><div class="purpose-grid" role="group" aria-label="건물을 찾는 목적">${PURPOSES.map((p,i)=>`<button class="purpose-choice" data-action="choose-purpose" data-value="${p.id}" aria-pressed="${state.draft.purpose===p.id}"><span class="purpose-number">0${i+1}</span><b>${p.label}</b><span>${p.description}</span></button>`).join('')}</div><button class="purpose-undecided" data-action="choose-purpose" data-value="" aria-pressed="${!state.draft.purpose}">아직 정하지 않았어요 ${!state.draft.purpose?'✓':''}</button><button class="primary" data-action="to-budget">${state.draft.purpose==='new-build'?'신축 용도·부지 조건 선택':'예산 선택하기'} ${arrow}</button><p class="wizard-foot">목적은 언제든 바꿀 수 있어요.</p></section>`;
}

function buildUse() {
  return `<section class="wizard build-wizard">${back('back-purpose')}${progress('build-use')}<h1>신축 계획을<br>조금 더 알려주세요.</h1>${buildCriteriaFields(state.draft)}<p class="validation" id="build-error" role="alert"></p><button class="primary" data-action="build-to-budget">예산 선택하기 ${arrow}</button></section>`;
}

function budget() {
  return `<section class="wizard">${back(state.draft.purpose==='new-build'?'back-build-use':'back-purpose')}${progress(2)}<h1>매입 예산은<br>얼마로 생각하시나요?</h1><p class="subline">매매가격 기준으로 찾아드려요.<br>세금과 공사비 등 추가 비용은 포함하지 않은 금액이에요.</p>
  <div class="preset-grid" role="group" aria-label="매입 예산 선택">${[20,30,50,100].map(value => `<button class="choice" data-action="budget" data-value="${value}" aria-pressed="${String(state.draft.budgetEok) === String(value)}">${value}억<small>이하</small></button>`).join('')}</div>
  <label class="input-label" for="budget-input">다른 금액을 생각하고 있어요</label><div class="amount-wrap"><input id="budget-input" type="text" inputmode="decimal" autocomplete="off" placeholder="금액 직접 입력" value="${escape(state.draft.budgetEok)}" aria-describedby="budget-error"><span>억원 이하</span></div><p class="validation" id="budget-error" aria-live="polite"></p>
  <button class="primary" data-action="region" ${validBudget() ? '' : 'disabled'}>지역·추가 조건 선택 ${arrow}</button><p class="wizard-foot">선택한 조건은 결과 화면에서 다시 바꿀 수 있어요.</p></section>`;
}

const rentSummary = draft => [draft.dealType||'전세·월세 전체',draft.maxDeposit?`보증금 ${escape(draft.maxDeposit)}만원 이하`:'보증금 제한 없음',draft.maxMonthly?`월세 ${escape(draft.maxMonthly)}만원 이하`:'월세 제한 없음',escape(areaText(draft))].join(' · ');
function rentRegion() {
  return `<section class="wizard">${back(state.editing?'cancel-edit':'back-trade',state.editing?'조건 변경 취소':'거래 유형으로')}${progress('region')}<h1>어느 지역의<br>임대 매물을 찾으세요?</h1><p class="subline">지역과 동을 고르고 전세·월세 조건을 설정하세요.<br>비워두면 전체 지역·조건 전체로 찾아요.</p>
  <button class="all-seoul" data-action="all-seoul" aria-pressed="${!state.draft.districts.length}">전체 지역 <span aria-hidden="true">${!state.draft.districts.length ? '✓' : '○'}</span></button>
  <div class="districts" role="group" aria-label="지역 선택">${DISTRICTS.map(d => `<button data-action="district" data-value="${d}" aria-pressed="${state.draft.districts.includes(d)}">${d}</button>`).join('')}</div>
  ${neighborhoodsSection()}
  ${rentCriteriaFields(state.draft)}<p class="validation" id="criteria-error" role="alert"></p><p class="selected-summary" aria-live="polite">${rentSummary(state.draft)}</p><button class="primary" data-action="apply">조건에 맞는 임대 매물 보기 ${arrow}</button><p class="wizard-foot">임대 정보는 외부 수집 기준이며 계약 전 현장 확인이 필요해요.</p></section>`;
}
function region() {
  if(state.draft.tradeType==='rent') return rentRegion();
  return `<section class="wizard">${back('back-budget')}${progress(3)}<h1>어느 지역을<br>보고 싶으세요?</h1><p class="subline">원하는 지역을 여러 곳 선택할 수 있어요.<br>아직 정하지 않았다면 전체 지역로 살펴보세요.</p>
  <button class="all-seoul" data-action="all-seoul" aria-pressed="${!state.draft.districts.length}">전체 지역 <span aria-hidden="true">${!state.draft.districts.length ? '✓' : '○'}</span></button>
  <div class="districts" role="group" aria-label="지역 선택">${DISTRICTS.map(d => `<button data-action="district" data-value="${d}" aria-pressed="${state.draft.districts.includes(d)}">${d}</button>`).join('')}</div>
  ${neighborhoodsSection()}
  ${criteriaFields(state.draft)}<p class="validation" id="criteria-error" role="alert"></p><p class="selected-summary" aria-live="polite">${purposeLabel(state.draft.purpose)} · ${escape(state.draft.budgetEok)}억원 이하 · ${escape(areaText(state.draft))}</p><button class="primary" data-action="apply">조건에 맞는 매물 보기 ${arrow}</button><p class="wizard-foot">개발 가능성과 수익률을 추정해 순위를 매기지 않아요.</p></section>`;
}

function render(focus = true) {
  const version=++renderVersion;
  disposeExplorer?.();disposeExplorer=null;
  document.body.classList.toggle('map-results-open',state.screen==='results');
  syncAssistant();
  if(state.screen==='results') {
    app.innerHTML='<section class="screen-loading" aria-live="polite"><span></span><p>매물과 지도를 불러오고 있어요.</p></section>';
    loadExplorer().then(({mountExplorer})=>{
      if(version!==renderVersion||state.screen!=='results')return;
      const assistant=assistantPayload,openId=assistantOpenId;assistantPayload=null;assistantOpenId=null;const picksOnly=Boolean(state.picksOnly);state.picksOnly=false;const restoreParcel=state.restoreParcel;state.restoreParcel=false;const initialIds=Array.isArray(state.alertIds)?state.alertIds:null;state.alertIds=null;const initialSource=location.hash==='#favorites'?'favorites':location.hash==='#auction'?'auction':(pendingInitialSource||undefined);pendingInitialSource=null;const initialHeading=(()=>{const k=pathKey();return k==='search'?(state.applied?.tradeType==='rent'?'서울 상업용 임대 매물을 찾아보세요':'서울 상업용 건물·토지 매매 매물을 찾아보세요'):k==='auction'?'신축을 검토할 만한 서울 경매 물건을 찾아보세요':k==='onbid'?'신축 가능성까지 검토한 서울 공매 물건을 찾아보세요':undefined;})();
      disposeExplorer=mountExplorer(app,{conditions:state.applied,picksOnly,initialPane:state.pane,initialIds,assistant:assistant||undefined,initialSource,initialHeading,initialId:openId||new URLSearchParams(location.hash.slice(1)).get('listing'),initialParcel:restoreParcel?state.parcelSearch:null,onParcelChange:p=>{state.parcelSearch=p;},onAnalyze:listing=>{if(state.siteDraft?.listingId!==listing.id)state.siteDraft=createSiteDraft(listing);state.screen='analyze';history.pushState({screen:'analyze'},'','#analyze');render();},onConditionsChange:next=>{state.applied=next;if(!new URLSearchParams(location.hash.slice(1)).has('listing'))history.replaceState(null,'',location.pathname+'#search');return rememberSearch(next);},onEdit:()=>{
        state.draft=appliedDraft();
        state.editing=Boolean(state.applied);state.screen='trade';render();
      }});
    }).catch(()=>{if(version===renderVersion)app.innerHTML='<section class="screen-loading"><p>매물 자료를 불러오지 못했습니다.</p></section>';});
  } else if(state.screen==='analyze') {
    state.siteDraft??=createSiteDraft();
    app.innerHTML='<section class="screen-loading" aria-live="polite"><span></span><p>필지 검토 화면을 준비하고 있어요.</p></section>';
    loadSiteReview().then(({mountSiteReview})=>{
      if(version!==renderVersion||state.screen!=='analyze')return;
      disposeExplorer=mountSiteReview(app,{draft:state.siteDraft,onBack:()=>{const id=state.siteDraft.listingId,isListing=id&&!String(id).startsWith('parcel:');state.screen=id?'results':'home';if(id)state.restoreParcel=true;history.replaceState(null,'',location.pathname+(isListing?'#listing='+encodeURIComponent(id):''));render();}});
    }).catch(()=>{if(version===renderVersion)app.innerHTML='<section class="screen-loading"><p>검토 화면을 불러오지 못했습니다.</p></section>';});
  } else {
  app.innerHTML = ({ home, trade, 'auction-choice':auctionChoice, purpose, 'build-use':buildUse, budget, region })[state.screen]();
  if(state.screen==='region')ensureNeighborhoods();
  if(state.screen==='region'&&state.draft.purpose==='new-build')app.querySelector('.selected-summary').insertAdjacentHTML('afterend',`<p class="build-applied-summary">${escape(buildConditionLabels(state.draft).join(' · ')||'신축 추가 조건 없음')}</p>`);
  }
  document.title = screenTitle(state.screen);
  for(const selector of ['meta[property="og:title"]','meta[name="twitter:title"]'])document.querySelector(selector)?.setAttribute('content',document.title);
  if(state.screen==='home'&&!state.activity&&!state.activityError)loadActivity();
  if (focus) {
    const heading = app.querySelector('h1');
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
}

document.addEventListener('click', event => {
  const useButton=event.target.closest('[data-build-use]');
  if(useButton&&state.screen==='build-use'){
    state.draft.buildUse=useButton.dataset.buildUse||null;
    if(state.draft.buildUse!=='hotel')state.draft.preferTourism=false;
    render(false);app.querySelector(`[data-build-use="${useButton.dataset.buildUse}"]`).focus({preventScroll:true});return;
  }
  const button = event.target.closest('[data-action]');
  if (!button || button.disabled) return;
  const action = button.dataset.action;
  if (['home','find','analyze'].includes(action)) history.replaceState(null,'',location.pathname);
  if (action === 'login') {member.status==='ready'?openMember():openLogin();return;}
  if (action === 'assistant') {ensureAssistant().then(controls=>controls.open());return;}
  if (action === 'preview-member') {previewMember();return;}
  if (action === 'saved') {openMember();return;}
  if (action === 'notifications') {openNotifications();return;}
  if (action === 'home') { state.screen = 'home'; state.editing = false; }
  if (action === 'browse') { state.screen='results';state.applied=null;state.editing=false;state.picksOnly=false;history.replaceState(null,'',location.pathname); }
  if (action === 'find') {
    state.draft=appliedDraft();state.editing=false;state.conditionKey='primary';
    if(state.applied){state.screen='results';history.replaceState(null,'',location.pathname+'#search');}
    else state.screen='trade';
  }
  if (action === 'choose-trade') {
    const value=button.dataset.value==='rent'?'rent':'sale';
    state.draft.tradeType=value;
    if(value==='rent'){state.draft.purpose=null;Object.assign(state.draft,BUILD_DEFAULTS);state.screen='region';}
    else state.screen='auction-choice';
    render();return;
  }
  if (action === 'choose-auction') {
    const enabled=button.dataset.value==='yes';
    state.draft.auction={...(state.draft.auction||emptyAuction()),enabled};
    state.screen='purpose';
    render();return;
  }
  if (action === 'analyze') { state.screen = 'analyze'; state.editing = false; history.pushState({screen:'analyze'},'','#analyze'); }
  if (action === 'budget') {
    state.draft.budgetEok = button.dataset.value;
    render(false);
    app.querySelector(`[data-action="budget"][data-value="${state.draft.budgetEok}"]`).focus();
    return;
  }
  if (action === 'region' && validBudget()) state.screen = 'region';
  if (action === 'back-budget') state.screen = 'budget';
  if (action === 'back-purpose') state.screen = 'purpose';
  if (action === 'back-trade') state.screen = 'trade';
  if (action === 'back-auction') state.screen = 'auction-choice';
  if (action === 'choose-purpose') { state.draft.purpose=button.dataset.value||null;if(state.draft.purpose!=='new-build')Object.assign(state.draft,BUILD_DEFAULTS);render(false);app.querySelector(`[data-action="choose-purpose"][data-value="${button.dataset.value}"]`).focus();return; }
  if (action === 'to-budget') state.screen = state.draft.purpose==='new-build'?'build-use':'budget';
  if (action === 'back-build-use') state.screen='build-use';
  if (action === 'build-to-budget') {const checked=validateBuildCriteria(state.draft);if(!checked.ok){app.querySelector('#build-error').textContent=checked.message;return;}state.screen='budget';}
  if (action === 'district') {
    const value = button.dataset.value;
    state.draft.districts = state.draft.districts.includes(value) ? state.draft.districts.filter(d => d !== value) : [...state.draft.districts, value];
    const allowed = new Set(state.draft.districts.flatMap(d => (neighborhoodIndex?.[d] || [])));
    state.draft.neighborhoods = (state.draft.neighborhoods || []).filter(n => allowed.has(n));
    render(false);
    app.querySelector(`[data-action="district"][data-value="${value}"]`).focus();
    return;
  }
  if (action === 'toggle-neighborhoods') {
    state.neighborhoodsOpen = !state.neighborhoodsOpen;
    render(false);
    app.querySelector('[data-action="toggle-neighborhoods"]')?.focus();
    return;
  }
  if (action === 'neighborhood') {
    const value = button.dataset.value;
    state.draft.neighborhoods = (state.draft.neighborhoods || []).includes(value) ? state.draft.neighborhoods.filter(n => n !== value) : [...(state.draft.neighborhoods || []), value];
    render(false);
    app.querySelector(`[data-action="neighborhood"][data-value="${value}"]`)?.focus();
    return;
  }
  if (action === 'all-seoul') { state.draft.districts = []; state.draft.neighborhoods = []; render(false); app.querySelector('.all-seoul').focus(); return; }
  if (action === 'apply') {
    if(state.draft.tradeType==='rent'){
      const range=parseAreaRange(state.draft.minArea,state.draft.maxArea,state.draft.areaUnit);
      if(!range.ok){app.querySelector('#criteria-error').textContent=range.message;app.querySelector('[name="maxArea"]').focus();return;}
      const validRentNumber=value=>{const text=String(value??'').trim();return text===''||(/^\d+(?:\.\d+)?$/.test(text)&&Number(text)>=0);};
      if(!validRentNumber(state.draft.maxDeposit)||!validRentNumber(state.draft.maxMonthly)){app.querySelector('#criteria-error').textContent='보증금과 월세는 0 이상의 숫자로 입력해 주세요.';return;}
      const depositText=String(state.draft.maxDeposit??'').trim(),monthlyText=String(state.draft.maxMonthly??'').trim();
      state.applied={...state.draft,tradeType:'rent',budgetWon:null,districts:[...state.draft.districts],neighborhoods:[...(state.draft.neighborhoods||[])],minAreaM2:range.minAreaM2,maxAreaM2:range.maxAreaM2,dealType:state.draft.dealType||'',maxDeposit:depositText,maxMonthly:monthlyText,maxDepositWon:depositText?Math.round(Number(depositText)*10000):null,maxMonthlyRentWon:monthlyText?Math.round(Number(monthlyText)*10000):null,rentSort:state.draft.rentSort||'deposit',sort:state.draft.rentSort||'deposit',purpose:null,zones:[],auction:normalizeAuction({enabled:false})};
      completedThisVisit=true;rememberSearch(state.applied);state.conditionKey='primary';
      logEvent('condition_applied',{tradeType:'rent',districts:state.applied.districts||[],dealType:state.applied.dealType||null,maxDepositWon:state.applied.maxDepositWon??null,maxMonthlyRentWon:state.applied.maxMonthlyRentWon??null,minAreaM2:state.applied.minAreaM2??null,maxAreaM2:state.applied.maxAreaM2??null});
      state.screen='results';state.editing=false;
      history.replaceState(null,'',location.pathname+'#search');
    } else {
      if (!validBudget()) { state.screen = 'budget'; render(); return; }
      const range=parseAreaRange(state.draft.minArea,state.draft.maxArea,state.draft.areaUnit);
      if(!range.ok){app.querySelector('#criteria-error').textContent=range.message;app.querySelector('[name="maxArea"]').focus();return;}
      const draftAuction=state.draft.auction||{};
      state.applied = { ...state.draft,tradeType:'sale',budgetWon:budgetWon(),districts:[...state.draft.districts],neighborhoods:[...(state.draft.neighborhoods||[])],zones:[...state.draft.zones],minAreaM2:range.minAreaM2,maxAreaM2:range.maxAreaM2,sort:'price',
        auction:normalizeAuction({enabled:draftAuction.enabled===true,source:draftAuction.source,dealType:draftAuction.dealType,saleKind:draftAuction.saleKind,failMax:draftAuction.failMax,usages:draftAuction.usages,maxPriceWon:draftAuction.maxPriceEok?Number(draftAuction.maxPriceEok)*1e8:null,maxBidRate:draftAuction.maxBidRate?Number(draftAuction.maxBidRate):null}) };
      completedThisVisit=true;rememberSearch(state.applied);state.conditionKey='primary';
      logEvent('condition_applied',{districts:state.applied.districts||[],budgetWon:state.applied.budgetWon||null,minAreaM2:state.applied.minAreaM2??null,maxAreaM2:state.applied.maxAreaM2??null,zones:state.applied.zones||[],purpose:state.applied.purpose||null,buildUse:state.applied.buildUse||null,preferTourism:state.applied.preferTourism===true,excludeEducation:state.applied.excludeEducation===true,excludeHeritage:state.applied.excludeHeritage===true,auctionEnabled:state.applied.auction?.enabled===true});
      state.screen = 'results'; state.editing = false;
      history.replaceState(null,'',location.pathname+'#search');
    }
  }
  if (action === 'edit') {
    state.draft = appliedDraft();
    state.editing = true; state.screen = 'trade';
  }
  if (action === 'cancel-edit') {
    state.draft = appliedDraft();
    state.editing = false; state.screen = 'results';
  }
  render();
});

app.addEventListener('input', event => {
  if(state.screen==='region'&&event.target.matches('[name=minArea],[name=maxArea],[name=areaUnit],[name=zone],[name=sort],[name=stationName],[name=maxDistanceM],[name=auction],[name=auctionSource],[name=auctionDealType],[name=auctionSaleKind],[name=auctionUsage],[name=auctionMaxPrice],[name=auctionMaxBidRate],[name=auctionFailMax],[name=dealType],[name=maxDeposit],[name=maxMonthly],[name=rentSort],[name=rentQuery]')){
    if(state.draft.tradeType==='rent'){
      Object.assign(state.draft,readRentCriteriaFields(app));
      const help=app.querySelector('[data-area-help]');if(help)help.textContent=rentAreaHelp(state.draft);
    } else {
      Object.assign(state.draft,readCriteriaFields(app));
      const help=app.querySelector('[data-area-help]');if(help)help.textContent=areaHelp(state.draft);
      const body=app.querySelector('.auction-condition-body');if(body)body.hidden=!state.draft.auction?.enabled;
    }
    app.querySelector('#criteria-error').textContent='';return;
  }
  if (event.target.id !== 'budget-input') return;
  state.draft.budgetEok = event.target.value;
  const valid = validBudget();
  app.querySelector('[data-action="region"]').disabled = !valid;
  document.querySelector('#budget-error').textContent = state.draft.budgetEok && !valid ? '0보다 큰 금액을 숫자로 입력해 주세요.' : '';
  app.querySelectorAll('[data-action="budget"]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.value === state.draft.budgetEok)));
});
app.addEventListener('change',event=>{
  const input=event.target;
  if(state.screen!=='build-use'||!input.matches('[data-build-control]'))return;
  state.draft[input.dataset.buildControl]=input.type==='checkbox'?input.checked:input.value?Number(input.value):null;
});
app.addEventListener('keydown', event => {
  if(state.screen!=='region'||!event.target.matches('#neighborhood-input')||event.key!=='Enter')return;
  event.preventDefault();
  const {district,neighborhood}=parseGuDong(event.target.value);
  if(district&&!state.draft.districts.includes(district))state.draft.districts.push(district);
  if(neighborhood&&!state.draft.neighborhoods.includes(neighborhood))state.draft.neighborhoods.push(neighborhood);
  event.target.value='';
  render(false);
  app.querySelector('#neighborhood-input')?.focus();
});
routeFromPath();
render(false);
// 지역 단계에서 바로 쓸 수 있도록 구·동 목록을 미리 받아둔다.
ensureNeighborhoods();
function routeFromPath(){
  const key=pathKey();
  if(key==='search'){state.screen='results';return true;}
  if(key==='gallery'){state.screen='results';state.picksOnly=false;return true;}
  if(key==='auction'){state.screen='results';pendingInitialSource='auction';return true;}
  if(key==='onbid'){state.screen='results';pendingInitialSource='onbid';return true;}
  if(key==='new-build'||key==='analyze'){state.siteDraft??=createSiteDraft();state.screen='analyze';return true;}
  return false;
}
function routeFromHash(){
  const h=location.hash;
  if(new URLSearchParams(h.slice(1)).has('listing')||h==='#search'||h==='#favorites'||h==='#assistant'||h==='#auction'||h==='#redevelop'){if(state.screen==='analyze')state.restoreParcel=true;state.screen='results';render(false);return true;}
  if(h==='#analyze'){state.siteDraft??=createSiteDraft();state.screen='analyze';render(false);return true;}
  return false;
}
window.addEventListener('popstate',()=>{if(!routeFromHash()){state.screen='home';render(false);}});
routeFromHash();
// 상단 '경매' 링크는 같은 페이지에서 해시만 바뀌므로 hashchange로도 결과 화면을 연다.
window.addEventListener('hashchange',()=>{routeFromHash();});

async function loadActivity() {
  try {
    const response=await apiFetch('/api/activity');
    if (!response.ok) throw new Error('Data unavailable');
    const data=await response.json();
    if (!Array.isArray(data.items)) throw new Error('Invalid response');
    state.activity=data;
    state.activityError=false;
  } catch { state.activityError=true; }
  const section=app.querySelector('#market-activity');
  if (section) section.innerHTML=activity();
}
// Activity reads a local completed-run summary; it does not query Supabase on each visit.
setInterval(()=>{if(state.screen==='home'&&!document.hidden)loadActivity();},60000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&state.screen==='home')loadActivity();});


