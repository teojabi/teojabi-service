import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { nearbyTransactions } from './market.mjs';
import { adaptDiscoRows } from './disco-adapter.mjs';
import { DISCO_CONTRACT } from './disco-contract.mjs';
import { browseCatalog, suggestCatalogChanges, validParcelGeometry, DOCUMENT_LINKS } from './catalog.mjs';
import { buildRiskReview, buildBuildingRecords, buildParcelContext } from './risk-policy.mjs';
import { normalizeSiteParcels } from './site-policy.mjs';
import { normalizeLandRecord } from './land-policy.mjs';
import { allowedReviewWrite, runCuration, readReviewBody } from './curation-api.mjs';
import { parseAssistant, buildResult, buildAuctionResult, buildCombinedResult, hasMeaningfulFilters } from './assistant-parse.mjs';
import { runAssistant } from './assistant-api.mjs';
import { selectedCatalog, validListingId } from './selected-catalog.mjs';
import { DISTRICTS } from './policy.mjs';
import { serviceConfig, allowedOrigin, allowedReferer, authorizeCuration, authorizeUser } from './server-access.mjs';
import { checkPremiumAccess } from './premium-guard.mjs';
import { buildScene as buildMassingScene, getBasemap } from './vworld-scene.mjs';
const service=serviceConfig();
// Origin·Referer 없는 비브라우저 요청 차단. 긴급 시 TEOJABI_API_GUARD=off 로 해제한다.
const apiGuardOn=process.env.TEOJABI_API_GUARD!=='off';

const positiveInt=(name,fallback)=>{const value=Number.parseInt(process.env[name]??'',10);return Number.isFinite(value)&&value>0?value:fallback;};
const RATE_WINDOW_MS=positiveInt('TEOJABI_RATE_LIMIT_WINDOW_MS',60_000);
const STATIC_RATE_LIMIT=positiveInt('TEOJABI_STATIC_RATE_LIMIT',240);
const API_RATE_LIMIT=positiveInt('TEOJABI_API_RATE_LIMIT',120);
const HEAVY_RATE_LIMIT=positiveInt('TEOJABI_HEAVY_RATE_LIMIT',60);
const MAX_RATE_BUCKETS=positiveInt('TEOJABI_RATE_LIMIT_MAX_BUCKETS',50_000);
const blockAiCrawlers=process.env.TEOJABI_BLOCK_AI_CRAWLERS!=='off';
const DEFAULT_BOT_PATTERN=/(?:GPTBot|ChatGPT-User|OAI-SearchBot|CCBot|ClaudeBot|Claude-Web|anthropic-ai|Google-Extended|Bytespider|PerplexityBot|Amazonbot|Applebot-Extended|meta-externalagent|FacebookBot|cohere-ai|Diffbot|Omgilibot|ImagesiftBot|FriendlyCrawler|Scrapy|AhrefsBot|SemrushBot|MJ12bot|DotBot|PetalBot|DataForSeoBot|Barkrowler)/i;
let blockedBotPattern=DEFAULT_BOT_PATTERN;
if(process.env.TEOJABI_BLOCKED_BOT_USER_AGENTS){
  try{blockedBotPattern=new RegExp(process.env.TEOJABI_BLOCKED_BOT_USER_AGENTS,'i');}catch{/* 잘못된 정규식은 기본값 사용 */}
}
const rateBuckets=new Map();
const isLoopback=address=>address==='127.0.0.1'||address==='::1'||address==='::ffff:127.0.0.1';
function requestIp(request){
  const socketIp=request.socket?.remoteAddress||'';
  if(!isLoopback(socketIp))return socketIp||'unknown';
  const xff=String(request.headers['x-forwarded-for']||'').split(',').map(hop=>hop.trim()).filter(Boolean);
  return xff[xff.length-1]||String(request.headers['x-real-ip']||'').trim()||socketIp||'unknown';
}
function ratePolicy(path){
  if(path==='/api/health'||path==='/api/runtime')return {key:'meta',limit:STATIC_RATE_LIMIT};
  if(path.startsWith('/api/')){
    if(/^\/api\/(?:site-parcels|parcel-context\/|parcel-documents\/|commercial(?:\/|$)|surrounding(?:\/|$)|redevelop-|land-use\/|risk\/|site-context\/|building-records\/|land-record\/|nearby-transactions\/)/.test(path))return {key:'heavy',limit:HEAVY_RATE_LIMIT};
    return {key:'api',limit:API_RATE_LIMIT};
  }
  return {key:'static',limit:STATIC_RATE_LIMIT};
}
function applySecurityHeaders(request,response){
  response.setHeader('X-Content-Type-Options','nosniff');
  response.setHeader('X-Frame-Options','DENY');
  response.setHeader('Referrer-Policy','strict-origin-when-cross-origin');
  response.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  response.setHeader('Cross-Origin-Resource-Policy','same-site');
  // API/베타 서비스는 검색엔진 색인 대상이 아니다.
  response.setHeader('X-Robots-Tag','noindex, nofollow, noarchive');
  if(String(request.url||'').startsWith('/api/'))response.setHeader('Cache-Control','no-store');
  if(service.production)response.setHeader('Strict-Transport-Security','max-age=31536000; includeSubDomains');
}
function applyRateLimit(request,response){
  const path=String(request.url||'').split('?')[0]||'/';
  const policy=ratePolicy(path);
  const now=Date.now();
  const key=`${requestIp(request)}:${policy.key}`;
  let bucket=rateBuckets.get(key);
  if(!bucket||bucket.resetAt<=now){
    if(rateBuckets.size>=MAX_RATE_BUCKETS){const oldest=rateBuckets.keys().next().value;if(oldest)rateBuckets.delete(oldest);}
    bucket={count:0,resetAt:now+RATE_WINDOW_MS};
  }
  bucket.count+=1;
  rateBuckets.set(key,bucket);
  const remaining=Math.max(0,policy.limit-bucket.count);
  response.setHeader('RateLimit-Limit',String(policy.limit));
  response.setHeader('RateLimit-Remaining',String(remaining));
  response.setHeader('RateLimit-Reset',String(Math.ceil((bucket.resetAt-now)/1000)));
  if(bucket.count>policy.limit){
    response.setHeader('Retry-After',String(Math.ceil((bucket.resetAt-now)/1000)));
    const api=path.startsWith('/api/');
    response.writeHead(429,{'Content-Type':api?'application/json; charset=utf-8':'text/plain; charset=utf-8','Cache-Control':'no-store'});
    response.end(api?JSON.stringify({status:'error',message:'Too many requests'}):'Too many requests');
    return false;
  }
  return true;
}
setInterval(()=>{
  const now=Date.now();
  for(const [key,bucket] of rateBuckets)if(bucket.resetAt<=now)rateBuckets.delete(key);
},RATE_WINDOW_MS).unref();

// 회원 전용 데이터 경로. 큐레이션/매물/지구단위계획/건축분석/상권·주변정보가 포함된다.
const PREMIUM_PREFIXES=['/api/catalog','/api/recommendations','/api/listings/','/api/site-parcels',
  '/api/parcel-context/','/api/parcel-documents/','/api/commercial','/api/surrounding',
  '/api/redevelop-','/api/land-use/','/api/risk/','/api/site-context/','/api/building-records/',
  '/api/land-record/','/api/nearby-transactions/','/api/assistant'];
const isPremiumPath=path=>PREMIUM_PREFIXES.some(prefix=>path===prefix||path.startsWith(prefix));
async function ensurePremiumAccess(request,response,path){
  const access=await authorizeUser(request,service);
  if(access.status!==200){
    send(response,request,{status:access.status===401?'auth-required':'error',message:access.status===401?'로그인이 필요합니다.':'로그인 상태를 확인할 수 없습니다.'},access.status===401?401:503);
    return false;
  }
  request.teojabiUser=access;
  // ADMIN은 큐레이션/검수 때문에 대량 조회가 필요하므로 쿼터·열거 차단에서 제외한다.
  if(service.production&&access.role!=='ADMIN'){
    const guard=checkPremiumAccess({userId:access.userId,path,url:request.url});
    if(!guard.ok){
      // 제한 종류(시간당/연속/일일/열거)는 서버 로그에만 남기고 클라이언트에는 공통 응답만 준다.
      response.setHeader('Retry-After',String(approximateRetrySeconds(guard.retryAfter)));
      send(response,request,{status:'rate-limited',message:retryMessage(guard.retryAfter)},guard.status);
      return false;
    }
  }
  return true;
}
function clampCatalogLimit(query,request){
  const max=!service.production||request.teojabiUser?.role==='ADMIN'?500:100;
  const requested=Number(query.get('limit'));
  if(Number.isFinite(requested)&&requested>max)query.set('limit',String(max));
}
// 제한 해제까지 남은 시간을 대략 1시간 단위로 올림해서 안내한다.
function approximateRetrySeconds(seconds){
  const safe=Number.isFinite(seconds)&&seconds>0?seconds:1;
  return Math.max(1,Math.ceil(safe/3600))*3600;
}
function retryMessage(seconds){
  const safe=Number.isFinite(seconds)&&seconds>0?seconds:1;
  if(safe<3600)return '요청이 일시 제한되었습니다. 1시간 이내에 다시 시도해 주세요.';
  const hours=Math.max(1,Math.ceil(safe/3600));
  return `요청이 일시 제한되었습니다. 약 ${hours}시간 후 다시 시도해 주세요.`;
}

const root = fileURLToPath(new URL('.', import.meta.url));
const cachePath=name=>process.env.TEOJABI_DATA_SOURCE==='supabase'&&/^\.local\/(selected-|curation-)/.test(name)?name.replace('.local/','.local/supabase/'):name;
const files = new Map([
  ['/api-client.mjs',['api-client.mjs','text/javascript']],
  ['/signup.mjs',['signup.mjs','text/javascript']],
  ['/runtime-config.mjs',['runtime-config.mjs','text/javascript']],
  ['/record-fields.mjs',['record-fields.mjs','text/javascript']],
  ['/mobile-preview.html',['mobile-preview.html','text/html']],
  ['/curation.html',['curation.html','text/html']],
  ['/curation.mjs',['curation.mjs','text/javascript']],
  ['/curation.css',['curation.css','text/css']],
  ['/admin-access.mjs',['admin-access.mjs','text/javascript']],
  ['/assistant-icon.mjs',['assistant-icon.mjs','text/javascript']],
  ['/', ['index.html','text/html']], ['/index.html',['index.html','text/html']],
  ...['terms','privacy','paid-service','refund','business-info'].map(name=>[`/${name}.html`,[`${name}.html`,'text/html']]),
  ['/policy-pages.css',['policy-pages.css','text/css']],
  ['/styles.css',['styles.css','text/css']], ['/app.mjs',['app.mjs','text/javascript']],
  ['/theme.css',['theme.css','text/css']],['/theme.js',['theme.js','text/javascript']],
  ['/assets/logo.png',['assets/logo.png','image/png']],['/assets/favicon.ico',['assets/favicon.ico','image/x-icon']],
  ['/assets/symbol.webp',['assets/symbol.webp','image/webp']],
  ['/compare.mjs',['compare.mjs','text/javascript']], ['/member.mjs',['member.mjs','text/javascript']],
  ['/assistant.mjs',['assistant.mjs','text/javascript']],
  ['/policy.mjs',['policy.mjs','text/javascript']], ['/설계기준_v1.md',['설계기준_v1.md','text/plain']],
  ['/map-controller.mjs',['map-controller.mjs','text/javascript']],
  ['/explore.mjs',['explore.mjs','text/javascript']],
  ['/area-display.mjs',['area-display.mjs','text/javascript']],
  ['/search-options.mjs',['search-options.mjs','text/javascript']],
  ['/build-criteria.mjs',['build-criteria.mjs','text/javascript']],
  ['/criteria-ui.mjs',['criteria-ui.mjs','text/javascript']],
  ['/quick-filters.mjs',['quick-filters.mjs','text/javascript']],
  ['/recent-search.mjs',['recent-search.mjs','text/javascript']],
  ['/inline-context.mjs',['inline-context.mjs','text/javascript']],
  ['/commercial-context.mjs',['commercial-context.mjs','text/javascript']],
  ['/surrounding-context.mjs',['surrounding-context.mjs','text/javascript']],
  ['/landuse-context.mjs',['landuse-context.mjs','text/javascript']],
  ['/building-records.mjs',['building-records.mjs','text/javascript']],
  ['/land-records.mjs',['land-records.mjs','text/javascript']],
  ['/land-policy.mjs',['land-policy.mjs','text/javascript']],
  ['/site-view.mjs',['site-view.mjs','text/javascript']],
  ['/site-export.mjs',['site-export.mjs','text/javascript']],
  ['/site-inputs.mjs',['site-inputs.mjs','text/javascript']],
  ['/site-context.mjs',['site-context.mjs','text/javascript']],
  ['/architect.html',['architect.html','text/html']],
  ['/architect.mjs',['architect.mjs','text/javascript']],
  ['/architect-page.mjs',['architect-page.mjs','text/javascript']],
  ['/risk-policy.mjs',['risk-policy.mjs','text/javascript']],
  ['/auction.html',['auction.html','text/html']],
  ['/auction.mjs',['auction.mjs','text/javascript']],
  ['/auction-filters.mjs',['auction-filters.mjs','text/javascript']],
]);
async function readOptionalJson(name) {
  try { return JSON.parse((await readFile(join(root, cachePath(name)), 'utf8')).replace(/^\uFEFF/,'')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
const execute=promisify(execFile);
let catalogPromise, zoningPromise,developmentPromise,normalizedCatalogPromise;
let catalogVersion=0;
let registeredSnapshotCache=null;
let registeredSnapshotCachedAt=0;
let sourceSnapshotCache=null;
let sourceSnapshotCachedAt=0;
let curationRefreshQueue=Promise.resolve();
// 스냅샷을 Supabase snapshots 테이블로 업로드해 서버리스(Edge Function)와 공유한다.
async function syncSnapshots() {
  try {
    const python = process.env.TEOJABI_PYTHON;
    if (!python) return;
    await execute(python, ['-X', 'utf8', join(root, 'upload-snapshots.py')], { timeout: 30000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' });
  } catch { /* 업로드 실패는 서비스 응답에 영향을 주지 않는다 */ }
}
async function registeredSnapshot(){
  if(registeredSnapshotCache&&Date.now()-registeredSnapshotCachedAt<5000)return registeredSnapshotCache;
  registeredSnapshotCache=await readOptionalJson('.local/curation-registered.json');
  registeredSnapshotCachedAt=Date.now();
  return registeredSnapshotCache;
}
async function sourceSnapshot(){
  if(sourceSnapshotCache&&Date.now()-sourceSnapshotCachedAt<5000)return sourceSnapshotCache;
  sourceSnapshotCache=await readOptionalJson('.local/curation-sources.json');
  sourceSnapshotCachedAt=Date.now();
  return sourceSnapshotCache;
}
async function localRead(operation,value) {
  const {stdout}=await execute(process.env.TEOJABI_PYTHON || 'C:/Users/yoon/AppData/Local/Programs/Python/Python310/python.exe',
    [join(root,'local-reader.py'),operation,...(value?[value]:[])],{windowsHide:true,timeout:25000,maxBuffer:32*1024*1024,encoding:'utf8'});
  return JSON.parse(stdout);
}
async function auctionRead(operation,value) {
  const {stdout}=await execute(process.env.TEOJABI_PYTHON || 'C:/Users/yoon/AppData/Local/Programs/Python/Python310/python.exe',
    [join(root,'auction_reader.py'),operation,...(value?[value]:[])],{windowsHide:true,timeout:25000,maxBuffer:32*1024*1024,encoding:'utf8'});
  return JSON.parse(stdout);
}
async function onbidRead(operation,value) {
  const {stdout}=await execute(process.env.TEOJABI_PYTHON || 'C:/Users/yoon/AppData/Local/Programs/Python/Python310/python.exe',
    [join(root,'onbid_reader.py'),operation,...(value?[value]:[])],{windowsHide:true,timeout:25000,maxBuffer:32*1024*1024,encoding:'utf8'});
  return JSON.parse(stdout);
}
// 같은 조건의 비서 검색은 60초간 결과를 재사용한다(반복 질의 응답 단축).
const assistantSearchCache=new Map();
async function runAssistantCached(filters){
  const key=JSON.stringify(filters||{});
  const hit=assistantSearchCache.get(key);
  if(hit&&Date.now()-hit.at<60000)return hit.value;
  const value=await runAssistant(root,filters);
  if(assistantSearchCache.size>=200)assistantSearchCache.delete(assistantSearchCache.keys().next().value);
  assistantSearchCache.set(key,{at:Date.now(),value});
  return value;
}
// 비서가 찾은 일반 네이버 매물은 선별 카탈로그에 없다. DB에서 같은 id로 다시 구성해 상세·대장 조회에 쓴다.
async function naverListing(sourceId) {
  if(!/^\d{1,30}$/.test(String(sourceId||'')))return null;
  try {
    const raw=await localRead('naver-listing',String(sourceId));
    if(!raw||raw.status!=='ready')return null;
    return {id:`naver:${raw.sourceId}`,source:'naver',sourceId:raw.sourceId,district:raw.district||'',neighborhood:raw.neighborhood||'',
      address:raw.address||'',pnu:raw.pnu||null,position:raw.position||null,priceWon:raw.priceWon||null,
      areaM2:raw.areaM2||null,floorAreaM2:raw.floorAreaM2||null,description:raw.description||'',floorInfo:raw.floorInfo||'',
      zoning:raw.zoning||{status:'missing',groups:[],entries:[]},development:null,kind:raw.kind||'building',kindConfirmed:true,
      areaSource:'listing',floorAreaSource:'listing',locationStatus:'pin-estimated',nearbyTransactions:{status:'unavailable',cases:[]}};
  } catch {return null;}
}
async function findListing(id) {
  const key=String(id||'');
  if(key.startsWith('disco:'))return discoListing(key.slice('disco:'.length));
  if(key.startsWith('auction:'))return auctionListing(key.slice('auction:'.length));
  if(key.startsWith('onbid:'))return onbidListing(key.slice('onbid:'.length));
  const data=await catalog();
  return data.rows.find(row=>row.id===key)||await naverListing(key.split(':').slice(1).join(':'));
}
// 법원 소재지 문자열을 대지위치(지번)와 상세주소(건물·호)로 나눈다. 대지위치로 대장·구역 매칭을 시도한다.
const splitAuctionAddress = item => {
  const full=String(item.full_address||'').trim(),lot=String(item.lot_no||'').trim();
  let land=full,detail=String(item.building_list||'').trim();
  if(lot){const idx=full.indexOf(lot);if(idx>=0){land=full.slice(0,idx+lot.length).trim();const rest=full.slice(idx+lot.length).trim();if(rest)detail=rest;}}
  if(!land)land=[item.sido,item.sigu,item.dong,lot].map(v=>String(v||'').trim()).filter(Boolean).join(' ');
  return {land,detail};
};
// 경매 상세는 파이썬 실행이 필요해, 상세·목록 해석이 같은 결과를 재사용하도록 잠시 캐시한다.
const auctionDetailCache=new Map();
async function auctionDetail(docid) {
  const key=String(docid||'');
  const cached=auctionDetailCache.get(key);
  if(cached&&Date.now()-cached.at<60000)return cached.value;
  const raw=await auctionRead('detail',key);
  if(auctionDetailCache.size>=200)auctionDetailCache.delete(auctionDetailCache.keys().next().value);
  auctionDetailCache.set(key,{at:Date.now(),value:raw});
  return raw;
}
// 경매 물건도 매물과 같은 상세(대장·구역·주변)를 쓸 수 있게 카탈로그 모양으로 맞춘다.
const auctionListingCache=new Map();
async function auctionListing(docid) {
  const key=String(docid||'');
  if(!/^[A-Za-z0-9]{4,40}$/.test(key))return null;
  const cached=auctionListingCache.get(key);
  if(cached&&Date.now()-cached.at<60000)return cached.value;
  try {
    const raw=await auctionDetail(key);
    let value=null;
    if(raw&&raw.status==='ready'&&raw.item){
      const it=raw.item,split=splitAuctionAddress(it);
      value={id:`auction:${it.docid}`,source:'auction',sourceId:String(it.docid),sourceUrl:it.source_url||'',
        district:it.sigu||'',neighborhood:it.dong||'',address:split.land||it.full_address||'',detailAddress:split.detail,
        pnu:/^11\d{17}$/.test(String(it.pnu||''))?it.pnu:null,
        position:Number.isFinite(it.lat)&&Number.isFinite(it.lng)?{lat:Number(it.lat),lng:Number(it.lng)}:null,
        priceWon:it.min_price==null?null:Number(it.min_price),areaM2:it.area_max==null?null:Number(it.area_max),floorAreaM2:null,
        description:'',floorInfo:'',kind:'building',kindConfirmed:true,areaSource:'listing',floorAreaSource:'listing',locationStatus:'pin-estimated',
        zoning:{status:'missing',groups:[],entries:[]},development:null,nearbyTransactions:{status:'unavailable',cases:[]},origin:'auction'};
    }
    if(auctionListingCache.size>=200)auctionListingCache.delete(auctionListingCache.keys().next().value);
    auctionListingCache.set(key,{at:Date.now(),value});
    return value;
  } catch {return null;}
}
// 비서가 찾은 디스코 매물도 상세·실거래 조회에 쓸 수 있게 같은 모양으로 맞춘다.
const validDiscoListingId=id=>typeof id==='string'&&/^disco:[A-Za-z0-9]{4,24}$/.test(id);
// 경매 물건(auction_item)은 카탈로그에 없어 좌표 기반으로 상세·주변 실거래를 조회한다.
const validAuctionListingId=id=>typeof id==='string'&&/^auction:[A-Za-z0-9]{4,40}$/.test(id);
// 공매 물건(onbid_item)도 카탈로그에 없어 좌표 기반으로 상세·주변 실거래를 조회한다.
const validOnbidListingId=id=>typeof id==='string'&&/^onbid:[A-Za-z0-9:._-]{4,80}$/.test(id);
async function onbidListing(value) {
  const [cltr,pbct]=String(value||'').split('::');
  if(!/^[A-Za-z0-9-]{4,30}$/.test(cltr))return null;
  try {
    const raw=await onbidRead('detail',pbct?`${cltr}::${pbct}`:cltr);
    if(!raw||raw.status!=='ready'||!raw.item)return null;
    const it=raw.item;
    const id=it.pbct_cdtn_no?`onbid:${it.cltr_mng_no}::${it.pbct_cdtn_no}`:`onbid:${it.cltr_mng_no}`;
    const lat=it.lat==null?NaN:Number(it.lat),lng=it.lng==null?NaN:Number(it.lng);
    let pnu=/^11\d{17}$/.test(String(it.pnu||''))?it.pnu:null;
    if(!pnu&&Number.isFinite(lat)&&Number.isFinite(lng)){
      try{const near=await localRead('nearest-parcel',JSON.stringify({lat,lng}));if(near&&near.status==='ready'&&near.pnu&&near.distanceM<=150)pnu=near.pnu;}catch{/* 위치 기반 필지 조회 실패 */}
    }
    return {id,source:'onbid',sourceId:String(it.cltr_mng_no),sourceUrl:'',district:it.sigu||'',neighborhood:it.dong||'',address:it.full_address||'',
      pnu,position:Number.isFinite(lat)&&Number.isFinite(lng)?{lat,lng}:null,
      priceWon:it.lowst_bid_prc==null?null:Number(it.lowst_bid_prc),areaM2:it.land_area_m2==null?null:Number(it.land_area_m2),floorAreaM2:null,
      description:'',floorInfo:'',kind:'building',kindConfirmed:true,areaSource:'listing',floorAreaSource:'listing',locationStatus:'pin-estimated',
      zoning:{status:'missing',groups:[],entries:[]},development:null,nearbyTransactions:{status:'unavailable',cases:[]},origin:'onbid'};
  } catch {return null;}
}
async function discoListing(sourceId) {
  if(!/^[A-Za-z0-9]{4,24}$/.test(String(sourceId||'')))return null;
  try {
    const raw=await localRead('disco-listing',String(sourceId));
    if(!raw||raw.status!=='ready')return null;
    return {id:`disco:${raw.sourceId}`,source:'disco',sourceId:raw.sourceId,sourceUrl:'',district:raw.district||'',neighborhood:raw.neighborhood||'',
      address:raw.address||'',pnu:raw.pnu||null,position:raw.position||null,priceWon:raw.priceWon||null,
      areaM2:raw.areaM2||null,floorAreaM2:raw.floorAreaM2||null,description:'',floorInfo:'',
      zoning:raw.zoning||{status:'missing',groups:[],entries:[]},development:null,kind:raw.kind||'building',kindConfirmed:true,
      areaSource:'listing',floorAreaSource:'listing',locationStatus:'pin-estimated',nearbyTransactions:{status:'unavailable',cases:[]}};
  } catch {return null;}
}
async function catalog() {
  const catalogFileVersion=await stat(join(root,cachePath('.local/selected-catalog.json'))).then(s=>s.mtimeMs).catch(error=>{if(error.code==='ENOENT')return 0;throw error;});
  const hiddenFileVersion=await stat(join(root,cachePath('.local/curation-hidden.json'))).then(s=>s.mtimeMs).catch(error=>{if(error.code==='ENOENT')return 0;throw error;});
  const version=catalogFileVersion+hiddenFileVersion;
  if(version!==catalogVersion){
    catalogVersion=version;
    catalogPromise=zoningPromise=developmentPromise=normalizedCatalogPromise=null;
    riskCache.clear();transactionCache.clear();
  }
  normalizedCatalogPromise??=loadCatalog().catch(error=>{normalizedCatalogPromise=null;throw error;});
  return normalizedCatalogPromise;
}
async function loadCatalog() {
  zoningPromise??=readOptionalJson('.local/selected-zoning.json').catch(error=>{zoningPromise=null;throw error;});
  developmentPromise??=readOptionalJson('.local/selected-development.json').catch(error=>{developmentPromise=null;throw error;});
  const [snapshot,zoning,development,hidden]=await Promise.all([readOptionalJson('.local/selected-catalog.json'),zoningPromise,developmentPromise,readOptionalJson('.local/curation-hidden.json')]);
  const hiddenIds=new Set(Array.isArray(hidden?.ids)?hidden.ids:[]);
  const filtered=snapshot&&Array.isArray(snapshot.rows)?{...snapshot,rows:snapshot.rows.filter(row=>!hiddenIds.has(row.id))}:snapshot;
  return selectedCatalog(filtered,zoning,development);
}
// 동 목록은 함께 배포하는 작은 정적 파일(neighborhoods.json)에서 읽는다. 무거운 스냅샷 파싱이나 DB 조회가 없다.
let neighborhoodCache=null, neighborhoodCachedAt=0, neighborhoodPromise=null;
async function neighborhoodIndex() {
  if(neighborhoodCache&&Date.now()-neighborhoodCachedAt<3600000)return neighborhoodCache;
  if(neighborhoodPromise)return neighborhoodPromise;
  neighborhoodPromise=(async()=>{
    let districts=null;
    try {
      const snapshot=JSON.parse(await readFile(join(root,'neighborhoods.json'),'utf8'));
      if(snapshot?.status==='ready'&&snapshot.districts&&Object.keys(snapshot.districts).length)districts=snapshot.districts;
    } catch {}
    if(!districts){
      const [snapshot,hidden]=await Promise.all([readOptionalJson('.local/selected-catalog.json'),readOptionalJson('.local/curation-hidden.json')]);
      const hiddenIds=new Set(Array.isArray(hidden?.ids)?hidden.ids:[]);
      const fallback={};
      for(const row of (snapshot?.rows||[])){ if(hiddenIds.has(row.id)||!row.district||!row.neighborhood)continue; (fallback[row.district]??=new Set()).add(row.neighborhood); }
      districts=Object.fromEntries(Object.entries(fallback).map(([d,set])=>[d,[...set].sort((a,b)=>a.localeCompare(b,'ko-KR'))]));
    }
    neighborhoodCache=districts; neighborhoodCachedAt=Date.now();
    return neighborhoodCache;
  })().finally(()=>{neighborhoodPromise=null;});
  return neighborhoodPromise;
}
const parcelCache=new Map();
const riskCache=new Map();
const transactionCache=new Map();
const stationCache=new Map();
let commercialAreasCache=null,commercialAreasCachedAt=0;
let transactionVersion=0;
async function refreshTransactionVersion(){
  const version=await stat(join(root,'.local/disco-daily/data-version.json')).then(s=>s.mtimeMs).catch(error=>{if(error.code==='ENOENT')return 0;throw error;});
  if(version!==transactionVersion){transactionVersion=version;transactionCache.clear();}
}
function send(response,request,result,status=200) {
  response.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  response.end(request.method==='HEAD'?undefined:JSON.stringify(result));
}
function staticHeaders(type,stats) {
  const etag=`W/"${stats.size.toString(16)}-${Math.trunc(stats.mtimeMs).toString(16)}"`;
  return {
    etag,
    headers:{
      'Content-Type': `${type}; charset=utf-8`,
      'Content-Length': stats.size,
      'Cache-Control':'no-cache',
      'ETag':etag,
      'Last-Modified':stats.mtime.toUTCString(),
      'X-Content-Type-Options':'nosniff'
    }
  };
}
createServer(async (request, response) => {
  applySecurityHeaders(request,response);
  if (!service.hosts.includes(request.headers.host||'')) {response.writeHead(403).end();return;}
  if (blockAiCrawlers && blockedBotPattern.test(String(request.headers['user-agent']||''))) {response.writeHead(403,{'Content-Type':'text/plain; charset=utf-8'}).end('Forbidden');return;}
  if (!applyRateLimit(request,response)) return;
  if(service.production&&request.url?.startsWith('/api/')) {
    const origin=request.headers.origin;
    if(!allowedOrigin(origin,service)){response.writeHead(403).end();return;}
    // Origin·Referer가 모두 없는 비브라우저 스크래퍼(curl/python 등)를 차단한다.
    // (브라우저는 같은 출처 GET이면 Referer를, 교차 출처면 Origin을 보낸다)
    if(apiGuardOn&&!origin&&!allowedReferer(request.headers.referer,service)){response.writeHead(403).end();return;}
    if(origin){response.setHeader('Access-Control-Allow-Origin',origin);response.setHeader('Access-Control-Allow-Credentials','true');response.setHeader('Vary','Origin');}
    if(request.method==='OPTIONS'){response.setHeader('Access-Control-Allow-Methods','GET,HEAD,POST,OPTIONS');response.setHeader('Access-Control-Allow-Headers','Content-Type');response.writeHead(204).end();return;}
  }
  if (request.url?.split('?')[0]==='/api/curation-image') {
    const access=await authorizeCuration(request,service);
    if(access!==200){send(response,request,{status:'forbidden',message:access===401?'관리자로 로그인해 주세요.':'관리자 권한을 확인할 수 없습니다.'},access);return;}
    if(request.method!=='POST'){send(response,request,{status:'invalid'},405);return;}
    const supabaseUrl=(process.env.SUPABASE_URL||'').replace(/\/$/,'');
    const serviceKey=process.env.SUPABASE_SERVICE_ROLE_KEY||'';
    const bucket=process.env.SUPABASE_BUCKET||'post-images';
    if(!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(supabaseUrl)||!serviceKey){send(response,request,{status:'error',message:'이미지 저장소가 설정되지 않았습니다.'},503);return;}
    const type=String(request.headers['content-type']||'').split(';')[0].trim().toLowerCase();
    const ext={'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif'}[type];
    if(!ext){send(response,request,{status:'invalid',message:'이미지 파일(jpg·png·webp)만 올릴 수 있어요.'},400);return;}
    const chunks=[];let bytes=0,tooBig=false;
    try{for await(const chunk of request){bytes+=chunk.length;if(bytes>8*1024*1024){tooBig=true;break;}chunks.push(chunk);}}
    catch{send(response,request,{status:'error'},400);return;}
    if(tooBig){send(response,request,{status:'invalid',message:'이미지는 8MB 이하만 올릴 수 있어요.'},413);return;}
    if(!bytes){send(response,request,{status:'invalid',message:'이미지가 비어 있어요.'},400);return;}
    const objectPath=`pick-analysis/${Date.now()}-${randomUUID().slice(0,8)}.${ext}`;
    const body=Buffer.concat(chunks);
    const putImage=()=>fetch(`${supabaseUrl}/storage/v1/object/${bucket}/${objectPath}`,{method:'POST',headers:{Authorization:`Bearer ${serviceKey}`,'Content-Type':type,'x-upsert':'true'},body});
    try{
      let upload=await putImage();
      if(!upload.ok){
        // 공개 버킷이 없으면 만들어 한 번 더 시도한다.
        try{await fetch(`${supabaseUrl}/storage/v1/bucket`,{method:'POST',headers:{Authorization:`Bearer ${serviceKey}`,'Content-Type':'application/json'},body:JSON.stringify({id:bucket,name:bucket,public:true})});}catch{}
        upload=await putImage();
      }
      if(!upload.ok){send(response,request,{status:'error',message:'이미지를 저장하지 못했습니다.'},502);return;}
      send(response,request,{status:'ready',url:`${supabaseUrl}/storage/v1/object/public/${bucket}/${objectPath}`});
    }catch{send(response,request,{status:'error',message:'이미지를 저장하지 못했습니다.'},502);}
    return;
  }
  if (request.url?.split('?')[0]==='/api/curation') {
    const access=await authorizeCuration(request,service);
    if(access!==200){send(response,request,{status:'forbidden',message:access===401?'관리자로 로그인해 주세요.':'관리자 권한을 확인할 수 없습니다.'},access);return;}
    if (!['GET','HEAD','POST'].includes(request.method)) {send(response,request,{status:'invalid'},405);return;}
    if(request.method==='POST'&&!(service.production?/^application\/json(?:\s*;|$)/i.test(request.headers['content-type']||''):allowedReviewWrite(request))){send(response,request,{status:'forbidden'},403);return;}
    let input;
    if(request.method==='POST') {
      try {input=await readReviewBody(request);} catch {send(response,request,{status:'invalid'},400);return;}
    }
    try {
      const params=new URL(request.url,'http://localhost').searchParams;
      if(request.method==='GET'&&params.get('mode')==='source-meta') {
        const snapshot=await sourceSnapshot();
        send(response,request,snapshot?.status==='ready'?{status:'ready',count:Array.isArray(snapshot.rows)?snapshot.rows.length:0,meta:snapshot.meta||{},cachedAt:snapshot.cachedAt}:{status:'missing',count:0});
        return;
      }
      const operation=request.method==='POST'?'update':params.get('mode')==='sources'?'sources':'list';
      if(request.method==='GET'&&operation==='list') {
        const snapshot=await registeredSnapshot();
        if(snapshot?.status==='ready') {send(response,request,{...snapshot,mode:'snapshot'});return;}
      }
      if(request.method==='GET'&&operation==='sources'&&params.get('refresh')!=='1') {
        const snapshot=await sourceSnapshot();
        if(snapshot?.status==='ready') {send(response,request,{...snapshot,mode:'snapshot'});return;}
      }
      const result=await runCuration(root,operation,input);
      if(request.method==='POST'&&result.status==='saved'&&(process.env.TEOJABI_DATA_SOURCE==='supabase')) {
        const python=process.env.TEOJABI_PYTHON;
        if(!python)throw new Error('Python not configured');
        curationRefreshQueue=curationRefreshQueue.catch(()=>{}).then(async()=>{
          for(const script of ['automation/assign_service_numbers.py','automation/prepare_selected_preview.py','refresh-zoning.py','refresh-development.py']) {
            await execute(python,['-X','utf8',join(root,script),...(script.startsWith('refresh-')?['--selected']:[])],{windowsHide:true,timeout:180000,maxBuffer:32*1024*1024,encoding:'utf8'});
          }
          await syncSnapshots();
          catalogPromise=zoningPromise=developmentPromise=normalizedCatalogPromise=null;catalogVersion=0;
          registeredSnapshotCache=null;registeredSnapshotCachedAt=0;
        });
      }
      if(request.method==='POST'&&result.status==='refreshed'&&(process.env.TEOJABI_DATA_SOURCE==='supabase')) {
        const python=process.env.TEOJABI_PYTHON;if(!python)throw new Error('Python not configured');
        for(const script of ['automation/assign_service_numbers.py','automation/prepare_selected_preview.py','refresh-zoning.py','refresh-development.py'])await execute(python,['-X','utf8',join(root,script),...(script.startsWith('refresh-')?['--selected']:[])],{windowsHide:true,timeout:180000,maxBuffer:32*1024*1024,encoding:'utf8'});
        await syncSnapshots();
        catalogPromise=zoningPromise=developmentPromise=normalizedCatalogPromise=null;catalogVersion=0;
      }
      if(request.method==='POST'&&result.status==='deleted') {
        catalogPromise=zoningPromise=developmentPromise=normalizedCatalogPromise=null;catalogVersion=0;
        if(['delete','bulk_delete','delete_all_picks'].includes(input?.action)&&process.env.TEOJABI_DATA_SOURCE==='supabase') {
          const python=process.env.TEOJABI_PYTHON;
          if(python)curationRefreshQueue=curationRefreshQueue.catch(()=>{}).then(async()=>{
            for(const script of ['automation/assign_service_numbers.py','automation/prepare_selected_preview.py'])await execute(python,['-X','utf8',join(root,script)],{windowsHide:true,timeout:180000,maxBuffer:32*1024*1024,encoding:'utf8'});
            await syncSnapshots();
            catalogPromise=zoningPromise=developmentPromise=normalizedCatalogPromise=null;catalogVersion=0;
            registeredSnapshotCache=null;registeredSnapshotCachedAt=0;
          });
        }
      }
      if(request.method==='POST'&&input?.action==='auto_select_200'&&result.status==='refreshed'&&process.env.TEOJABI_DATA_SOURCE!=='supabase') {
        await execute(process.env.TEOJABI_PYTHON || 'C:/Users/yoon/AppData/Local/Programs/Python/Python310/python.exe',
          ['-X','utf8',join(root,'automation/prepare_selected_preview.py')],{windowsHide:true,timeout:180000,maxBuffer:32*1024*1024,encoding:'utf8'});
        catalogPromise=zoningPromise=developmentPromise=normalizedCatalogPromise=null;catalogVersion=0;
      }
      // 삭제 직후 관리자 화면이 예전 스냅샷을 다시 읽어 '살아나는' 일이 없도록 스냅샷 재생성을 기다린다.
      if(request.method==='POST'&&result.status==='deleted'&&['delete','bulk_delete','delete_all_picks'].includes(input?.action)){
        try{await curationRefreshQueue;}catch{}
      }
      if(request.method==='POST'){registeredSnapshotCache=null;registeredSnapshotCachedAt=0;sourceSnapshotCache=null;sourceSnapshotCachedAt=0;}
      if(operation==='sources'){sourceSnapshotCache=null;sourceSnapshotCachedAt=0;}
      send(response,request,result,result.status==='conflict'?409:result.status==='invalid'?400:200);
    } catch {send(response,request,{status:'error',message:'로컬 후보 테이블을 불러오지 못했습니다.'},503);}
    return;
  }
  if (request.url?.split('?')[0]==='/api/public-data-status') {
    const access=await authorizeCuration(request,service);
    if(access!==200){send(response,request,{status:'forbidden',message:access===401?'관리자로 로그인해 주세요.':'관리자 권한을 확인할 수 없습니다.'},access);return;}
    if(!['GET','HEAD'].includes(request.method)){send(response,request,{status:'invalid'},405);return;}
    try {
      const result=await localRead('public-data-status');
      if(result?.status!=='ready'){send(response,request,result,503);return;}
      send(response,request,result);
    } catch {
      send(response,request,{status:'error',message:'공공데이터 갱신 상태를 불러오지 못했습니다.'},503);
    }
    return;
  }
  if (request.url?.split('?')[0]==='/api/assistant') {
    if(!await ensurePremiumAccess(request,response,'/api/assistant'))return;
    if(request.method!=='POST'){send(response,request,{status:'invalid'},405);return;}
    let body;
    try{body=await readReviewBody(request);}catch{send(response,request,{status:'invalid'},400);return;}
    const message=String(body?.message||'').slice(0,500);
    const condition=body?.condition&&typeof body.condition==='object'?body.condition:null;
    const edited=body?.filters&&typeof body.filters==='object'?body.filters:null;
    const history=Array.isArray(body?.history)?body.history.slice(-8).filter(h=>h&&typeof h==='object'):[];
    try {
      const parsed=await parseAssistant(message,condition,process.env.GEMINI_API_KEY,edited,history);
      if(!hasMeaningfulFilters(parsed.filters)){
        send(response,request,{status:'ready',
          reply:parsed.reply || (parsed.unsupported?`죄송해요, ${parsed.unsupported} 정보는 아직 확인할 수 없어요. 예) "종로구 상업지역 100억 이하 도로 6m"처럼 알려주세요.`:'조건을 이해하지 못했어요. 예) "마포구 30억 이하 건물", "홍대입구역 도보 3분"처럼 알려주세요.'),
          filters:parsed.filters,chips:[],total:0,groups:[],originTotals:{premium:0,registered:0,disco:0,naver:0},station:null,districts:[],suggestions:[],relaxations:[],unsupported:parsed.unsupported||null,searchedAt:null});
        return;
      }
      // 상권 조건이 있으면 지역 조건을 상권으로 대체한다(그 상권 반경의 매물만).
      if(parsed.filters && (parsed.filters.commercialCode||parsed.filters.commercialName||(parsed.filters.commercialType||[]).length)){
        delete parsed.filters.districts; delete parsed.filters.neighborhood; delete parsed.filters.stationName;
        if(!parsed.filters.commercialRadiusM) parsed.filters.commercialRadiusM=500;
      }
      // 경매·공매 조건 처리: 사용자가 '경매'를 직접 물으면 경매만, 저장 조건처럼 자동 포함이면 매물과 함께 보여준다.
      if(parsed.filters.auction?.enabled){
        try {
          const a=parsed.filters.auction,source=a.source||'court';
          const wantCourt=source==='court'||source==='both',wantOnbid=source==='onbid'||source==='both';
          const auctionOnly=/경매|공매|법원|온비드/.test(message);
          const listingFilters={...parsed.filters};delete listingFilters.auction;
          const dongs=[...(parsed.filters.neighborhoods||[]),...(parsed.filters.neighborhood?[parsed.filters.neighborhood]:[])];
          const listingPromise=(!auctionOnly&&hasMeaningfulFilters(listingFilters))?runAssistantCached(listingFilters).catch(()=>null):Promise.resolve(null);
          const courtPromise=wantCourt
            ?auctionRead('list',JSON.stringify({gu:parsed.filters.districts||[],dong:dongs,kind:parsed.filters.kind||'',usage:a.usages||[],
              zone:parsed.filters.zones||[],dealTypes:'whole,land',excludeEducation:parsed.filters.excludeEducation?1:'',excludeHeritage:parsed.filters.excludeHeritage?1:'',
              minArea:parsed.filters.minAreaM2||'',maxArea:parsed.filters.maxAreaM2||'',
              q:parsed.filters.q||'',maxPrice:a.maxPriceWon||'',maxBidRate:a.maxBidRate||'',maxFail:a.failMax||'',dealType:a.dealType||'',saleKind:a.saleKind||'',sort:'sale',size:60})).catch(()=>null)
            :Promise.resolve(null);
          const onbidPromise=wantOnbid
            ?onbidRead('list',JSON.stringify({gu:parsed.filters.districts||[],dong:dongs,usage:a.usages||[],
              zone:parsed.filters.zones||[],dealTypes:'whole,land',excludeEducation:parsed.filters.excludeEducation?1:'',excludeHeritage:parsed.filters.excludeHeritage?1:'',
              q:parsed.filters.q||'',maxPrice:a.maxPriceWon||'',dealType:a.dealType||'',sort:'bid',size:60,
              minArea:parsed.filters.minAreaM2||'',maxArea:parsed.filters.maxAreaM2||''})).catch(()=>null)
            :Promise.resolve(null);
          const [listingSearch,auctionData,onbidData]=await Promise.all([listingPromise,courtPromise,onbidPromise]);
          send(response,request,buildCombinedResult(parsed.filters,listingSearch,auctionData,onbidData));
        } catch {
          send(response,request,{status:'ready',reply:'경매·공매 자료를 불러오지 못했어요. 잠시 후 다시 시도해 주세요.',
            filters:parsed.filters,chips:[],total:0,groups:[],originTotals:{premium:0,registered:0,disco:0,naver:0,auction:0,onbid:0},station:null,districts:[],suggestions:[],relaxations:[],unsupported:null,searchedAt:null});
        }
        return;
      }
      // 저장·말한 구역 조건(관광숙박특화구역 우선, 교육보호구역·문화재보존구역 제외)은
      // assistant.py가 그대로 판정하므로 걷어내지 않고 함께 넘긴다.
      let search;
      try { search=await runAssistantCached(parsed.filters); }
      catch {
        send(response,request,{status:'ready',
          reply:'조건이 복잡해 지금은 결과를 가져오지 못했어요. 잠시 후 다시 시도하거나 조건을 조금 바꿔 주세요.',
          filters:parsed.filters,chips:[],total:0,groups:[],originTotals:{premium:0,registered:0,disco:0,naver:0},station:null,districts:[],suggestions:[],relaxations:[],unsupported:null,searchedAt:null});
        return;
      }
      if (search.stationMissing){
        send(response,request,{status:'ready',
          reply:`"${search.stationMissing}" 역을 찾지 못했어요. 역 이름을 정확히 알려주세요. 예) "홍대입구역 300m 이내"`,
          filters:parsed.filters,chips:[],total:0,groups:[],originTotals:{premium:0,registered:0,disco:0,naver:0},station:null,districts:[],suggestions:[],relaxations:[],unsupported:null,searchedAt:null});
        return;
      }
      const result=buildResult(parsed.filters,search,parsed.unsupported);
      if(parsed.source==='spoken'&&parsed.conflicts?.length)result.conditionNote='저장하신 조건과 다른 부분이 있어 말씀하신 조건으로 찾았어요.';
      send(response,request,result);
    } catch {send(response,request,{status:'error'},503);}
    return;
  }
  if (!['GET','HEAD'].includes(request.method)) { response.writeHead(405).end(); return; }
  let path;
  try { path = decodeURIComponent(new URL(request.url, 'http://localhost').pathname); }
  catch { response.writeHead(400).end(); return; }
  if (isPremiumPath(path)) {
    if(!await ensurePremiumAccess(request,response,path))return;
  }
  if (path==='/api/health') { send(response,request,{status:'ready',at:new Date().toISOString()}); return; }
  if (path==='/api/runtime') {
    try {
      const override=await readOptionalJson('.local/map-config.json');
      const oldConfig=service.production?'':await readFile(join(root,'../teojabi-service/frontend/js/config.js'),'utf8').catch(()=>'');
      const existing=oldConfig.match(/NAVER_MAP_CLIENT_ID\s*:\s*['"]([^'"]+)['"]/i)?.[1];
      const clientId=override?.clientId||process.env.NAVER_MAP_CLIENT_ID||existing||'';
      send(response,request,{clientId:/^[a-zA-Z0-9_-]{4,80}$/.test(clientId)&&!/YOUR|PLACEHOLDER/i.test(clientId)?clientId:'',authMode:override?.authMode==='legacy'?'legacy':'current',accountApiBase:process.env.DISCOVERY_API_BASE||''});
    } catch {send(response,request,{clientId:''});}
    return;
  }
  if (path==='/api/scene') {
    const sp=new URL(request.url,'http://localhost').searchParams;
    const q=sp.get('q')||'';
    const lat=Number(sp.get('lat')), lng=Number(sp.get('lng'));
    const center=(Number.isFinite(lat)&&Number.isFinite(lng))?{lat,lng}:null;
    try {
      const scene=await buildMassingScene(q,center);
      if(scene.status==='ready'&&scene.pnu){
        try{
          const pnu=scene.pnu;
          const ctx=buildParcelContext(pnu, await localRead('parcel-context',pnu));
          let land=null, blds=[];
          try{
            const rawDocs=await localRead('parcel-documents',pnu);
            const listing={id:pnu,sourceId:pnu,pnu,address:rawDocs.address};
            const landRes=normalizeLandRecord({...listing,areaM2:null}, rawDocs.land);
            if(landRes&&landRes.status==='ready') land={category:landRes.landCategory||null,areaM2:landRes.areaM2,dataDate:landRes.dataDate||null};
            const bRes=buildBuildingRecords(listing, rawDocs.registers);
            const items=(bRes&&bRes.recap&&Array.isArray(bRes.recap.items))?bRes.recap.items:[];
            blds=items.slice(0,3).map(b=>({name:b.name||null,use:b.use||null,above:b.aboveFloors,below:b.belowFloors,floorArea:b.floorAreaM2,landArea:b.landAreaM2,approval:b.approvalDate||null}));
          }catch(_e2){}
          const base=(ctx&&ctx.baseline)||{};
          const dp=(ctx&&ctx.districtParcel)||null;
          const zones=(ctx&&Array.isArray(ctx.zones))?ctx.zones.map(z=>({title:z.title||z.id||'',value:z.value||''})):[];
          const districts=(dp&&Array.isArray(dp.zones))?dp.zones.slice(0,6).map(z=>({name:z.dgmName||z.zoneName||'',standard:z.farStandard,allowed:z.farAllowed,upper:z.farUpper,bcr:z.bcr,heightM:z.heightM})):[];
          const legalFar=(dp&&dp.legal&&dp.legal.far!=null)?dp.legal.far:null;
          scene.analysis={
            zone:base.zone||null, originalZone:base.originalZone||null,
            far:(base.far!=null?base.far:legalFar),
            bcr:(base.bcr!=null?base.bcr:null),
            roadWidth:(ctx&&ctx.road&&ctx.road.widthM!=null)?ctx.road.widthM:null,
            land, buildings:blds, districts, zones,
          };
        }catch(_e){}
      }
      send(response,request,scene,scene.status==='ready'?200:scene.status==='empty'?400:404);
    } catch { send(response,request,{status:'error'},503); }
    return;
  }
  if (path==='/api/basemap') {
    const bbox=new URL(request.url,'http://localhost').searchParams.get('bbox')||'';
    const m=bbox.split(',').map(Number);
    if(m.length!==4||m.some(n=>!Number.isFinite(n))){send(response,request,{status:'error'},400);return;}
    try {
      const img=await getBasemap(m[0],m[1],m[2],m[3],1024,1024);
      response.writeHead(200,{'Content-Type':'image/png','Cache-Control':'public, max-age=3600','X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'cross-origin'});
      response.end(request.method==='HEAD'?undefined:img);
    } catch { response.writeHead(502,{'Content-Type':'text/plain; charset=utf-8'}); response.end('basemap error'); }
    return;
  }
  if (path==='/api/site-parcels') {
    const params=new URL(request.url,'http://localhost').searchParams;
    const query=params.has('pnu')?{pnu:params.get('pnu')}:params.has('address')?{address:params.get('address')}:
      params.has('lat')&&params.has('lng')?{lat:Number(params.get('lat')),lng:Number(params.get('lng'))}:null;
    if(!query){send(response,request,{status:'error'},400);return;}
    try {send(response,request,normalizeSiteParcels(await localRead('site-parcels',JSON.stringify(query))));}
    catch {send(response,request,{status:'error',features:[]},503);}
    return;
  }
  if(path.startsWith('/api/parcel-context/')) {
    const pnu=path.slice('/api/parcel-context/'.length),key=`parcel:${pnu}`;
    if(!/^11\d{17}$/.test(pnu)){send(response,request,{status:'error'},400);return;}
    try {
      if(!riskCache.has(key)) {
        const promise=localRead('parcel-context',pnu).then(raw=>buildParcelContext(pnu,raw));
        riskCache.set(key,promise);if(riskCache.size>100)riskCache.delete(riskCache.keys().next().value);
      }
      const result=await riskCache.get(key);
      if(result.status!=='ready')riskCache.delete(key);
      send(response,request,result,result.status==='error'?503:200);
    } catch {riskCache.delete(key);send(response,request,{status:'error'},503);}
    return;
  }
  if(path.startsWith('/api/parcel-documents/')) {
    const pnu=path.slice('/api/parcel-documents/'.length),key=`parcel-documents:${pnu}`;
    if(!/^11\d{17}$/.test(pnu)){send(response,request,{status:'error'},400);return;}
    try {
      if(!riskCache.has(key)) {
        if(riskCache.size>=100)riskCache.delete(riskCache.keys().next().value);
        riskCache.set(key,localRead('parcel-documents',pnu).catch(error=>{riskCache.delete(key);throw error;}));
      }
      const raw=await riskCache.get(key);
      const listing={id:pnu,sourceId:pnu,pnu,address:raw.address};
      const result={status:'ready',pnu,address:raw.address,
        building:buildBuildingRecords(listing,raw.registers),
        land:normalizeLandRecord({...listing,areaM2:null},raw.land),
        registry:{status:'external',url:DOCUMENT_LINKS.registry}};
      if(result.building.status==='error'||result.land.status==='error')riskCache.delete(key);
      send(response,request,result,result.building.status==='error'&&result.land.status==='error'?503:200);
    } catch {riskCache.delete(key);send(response,request,{status:'error'},503);}
    return;
  }
  if (path==='/api/commercial-areas') {
    try {
      if(!commercialAreasCache||Date.now()-commercialAreasCachedAt>300000){
        commercialAreasCache=await localRead('commercial-areas','{}');
        commercialAreasCachedAt=Date.now();
      }
      send(response,request,commercialAreasCache);
    } catch {send(response,request,{status:'error',areas:[]},503);}
    return;
  }
  if (path==='/api/commercial') {
    const params=new URL(request.url,'http://localhost').searchParams;
    const gu=(params.get('gu')||'').trim();
    const lat=Number(params.get('lat')),lng=Number(params.get('lng')),radius=Number(params.get('radius'))||500;
    if(!gu&&(!Number.isFinite(lat)||!Number.isFinite(lng))){send(response,request,{status:'missing'},400);return;}
    try {
      const result=await localRead('commercial',JSON.stringify(gu?{gu}:{lat,lng,radius}));
      send(response,request,result,result.status==='error'?503:200);
    } catch {send(response,request,{status:'error'},503);}
    return;
  }
  if (path==='/api/surrounding') {
    const params=new URL(request.url,'http://localhost').searchParams;
    const lat=Number(params.get('lat')),lng=Number(params.get('lng')),radius=Number(params.get('radius'))||1000;
    if(!Number.isFinite(lat)||!Number.isFinite(lng)){send(response,request,{status:'missing'},400);return;}
    try {
      const result=await localRead('surrounding',JSON.stringify({lat,lng,radius}));
      send(response,request,result,result.status==='error'?503:200);
    } catch {send(response,request,{status:'error'},503);}
    return;
  }
  if (path==='/api/redevelop-map') {
    const params=new URL(request.url,'http://localhost').searchParams;
    const boundsText=params.get('bounds');
    const payload={};
    if(boundsText){const nums=boundsText.split(',').map(Number);if(nums.length===4&&nums.every(Number.isFinite))payload.bounds=nums;}
    try {
      const result=await localRead('redevelop-map',JSON.stringify(payload));
      send(response,request,result,result.status==='error'?503:200);
    } catch {send(response,request,{status:'error',features:[]},503);}
    return;
  }
  if (path==='/api/redevelop-nearby') {
    const params=new URL(request.url,'http://localhost').searchParams;
    const lat=Number(params.get('lat')),lng=Number(params.get('lng')),radius=Number(params.get('radius'))||500;
    if(!Number.isFinite(lat)||!Number.isFinite(lng)){send(response,request,{status:'missing',rows:[]},400);return;}
    try {
      const result=await localRead('redevelop-nearby',JSON.stringify({lat,lng,radius}));
      send(response,request,result,result.status==='error'?503:200);
    } catch {send(response,request,{status:'error',rows:[]},503);}
    return;
  }
  if (path.startsWith('/api/redevelop-included/')) {
    const pnu=path.slice('/api/redevelop-included/'.length);
    if(!/^11\d{17}$/.test(pnu)){send(response,request,{status:'error',zones:[]},400);return;}
    try {
      const result=await localRead('redevelop-included',pnu);
      send(response,request,result,result.status==='error'?503:200);
    } catch {send(response,request,{status:'error',zones:[]},503);}
    return;
  }
  if (path.startsWith('/api/land-use/')) {
    const pnu=path.slice('/api/land-use/'.length);
    if(!/^11\d{17}$/.test(pnu)){send(response,request,{status:'error'},400);return;}
    try {
      const result=await localRead('land-use',pnu);
      send(response,request,result,result.status==='error'?503:200);
    } catch {send(response,request,{status:'error',items:[]},503);}
    return;
  }
  if (path.startsWith('/api/risk/') || path.startsWith('/api/site-context/') || path.startsWith('/api/building-records/') || path.startsWith('/api/land-record/')) {
    const compact=path.startsWith('/api/site-context/');
    const registers=path.startsWith('/api/building-records/');
    const land=path.startsWith('/api/land-record/');
    const operation=land?'land-record':registers?'registers':compact?'context':'risk';
    const id=path.slice(land?'/api/land-record/'.length:registers?'/api/building-records/'.length:compact?'/api/site-context/'.length:'/api/risk/'.length),cacheKey=`${operation}:${id}`;
    if(!validListingId(id)&&!validDiscoListingId(id)&&!validAuctionListingId(id)&&!validOnbidListingId(id)){send(response,request,{status:'missing'},404);return;}
    try {
      // 경매·공매 물건은 카탈로그에 없어도 대장·구역 조회가 되도록 한다.
      const data=await catalog().catch(error=>{if(validAuctionListingId(id)||validOnbidListingId(id))return {rows:[]};throw error;});
      const listing=await findListing(id);
      if(!listing){send(response,request,{status:'missing'},404);return;}
      if(!riskCache.has(cacheKey)) {
        if(riskCache.size>=100)riskCache.delete(riskCache.keys().next().value);
        riskCache.set(cacheKey,localRead('selected-'+operation,JSON.stringify({sourceId:listing.sourceId,pnu:listing.pnu,address:listing.address})).catch(error=>{riskCache.delete(cacheKey);throw error;}));
      }
      const result=(land?normalizeLandRecord:registers?buildBuildingRecords:buildRiskReview)(listing,await riskCache.get(cacheKey));
      if(!['ready','missing','invalid-area'].includes(result.status)||result.road?.status==='error')riskCache.delete(cacheKey);
      send(response,request,compact&&result.status!=='error'?{status:result.road.status==='error'?'partial':result.status,zones:result.zones,road:result.road}:result,result.status==='error'?503:200);
    } catch {send(response,request,{status:'error',message:'신축 검토 자료를 불러오지 못했습니다.'},503);}
    return;
  }
  if(path.startsWith('/api/nearby-transactions/')) {
    await refreshTransactionVersion().catch(()=>{});
    const id=path.slice('/api/nearby-transactions/'.length);
    if(!validListingId(id)&&!validDiscoListingId(id)&&!validAuctionListingId(id)&&!validOnbidListingId(id)){send(response,request,{status:'missing',cases:[]},404);return;}
    try {
      // 경매·공매 물건은 카탈로그에 없어 좌표로 계산하므로, 카탈로그가 없어도 계속 진행한다.
      const data=await catalog().catch(error=>{if(validAuctionListingId(id)||validOnbidListingId(id))return {rows:[]};throw error;});
      let listing=await findListing(id).catch(error=>{if(validAuctionListingId(id)||validOnbidListingId(id))return null;throw error;});
      if(!listing){
        // 카탈로그에 없는 비서 매물(터잡이 추천 등)은 전달받은 좌표로 계산한다.
        const params=new URL(request.url,'http://localhost').searchParams;
        const lat=Number(params.get('lat')),lng=Number(params.get('lng'));
        if(Number.isFinite(lat)&&Number.isFinite(lng)){
          let pnu=/^\d{19}$/.test(params.get('pnu')||'')?params.get('pnu'):null;
          if(!pnu){
            try{const near=await localRead('nearest-parcel',JSON.stringify({lat,lng}));if(near&&near.status==='ready'&&near.pnu&&near.distanceM<=150)pnu=near.pnu;}catch{/* 위치 기반 필지 조회 실패 */}
          }
          listing={id,source:id.split(':')[0],sourceId:id.split(':').slice(1).join(':'),sourceUrl:'',district:'',neighborhood:'',address:'',
            pnu,position:{lat,lng},priceWon:null,areaM2:null,floorAreaM2:null,kind:'building',origin:id.split(':')[0]};
        } else {send(response,request,{status:'missing',cases:[]},404);return;}
      }
      if(!transactionCache.has(id)) {
        if(transactionCache.size>=100)transactionCache.delete(transactionCache.keys().next().value);
        transactionCache.set(id,localRead('nearby-transactions',JSON.stringify(listing.position)).then(raw=>{
          if(raw.status!=='ready')throw new Error('Nearby data unavailable');
          return raw.rows;
        }).catch(error=>{transactionCache.delete(id);throw error;}));
      }
      const adapted=adaptDiscoRows(await transactionCache.get(id),listing,listing.position,DISCO_CONTRACT);
      const result=nearbyTransactions(listing,adapted.records,adapted.context,{matchKind:false,onePerParcel:true});
      for(const item of result.cases)item.address=data.rows.find(row=>row.pnu===item.pnu&&row.address)?.address||null;
      send(response,request,{...result,listingId:id});
    } catch {send(response,request,{status:'error',cases:[]},503);}
    return;
  }
  if (path==='/api/neighborhoods') {
    try { send(response,request,{status:'ready',districts:await neighborhoodIndex()}); }
    catch { send(response,request,{status:'error',districts:{}},503); }
    return;
  }
  if (path==='/api/catalog' || path.startsWith('/api/listings/') || path.startsWith('/api/parcels/')) {
    try {
      const data=await catalog();
      if (path==='/api/catalog') {
        const query=new URL(request.url,'http://localhost').searchParams;
        clampCatalogLimit(query,request);
        // 역에서 거리 조건: 역 좌표를 확인해 카탈로그 필터에 넘긴다.
        const stationName=(query.get('stationName')||'').trim();
        let station=null;
        if(stationName){
          const key=stationName.replace(/\s+/g,'');
          if(!stationCache.has(key))stationCache.set(key,localRead('station',stationName).catch(error=>{stationCache.delete(key);throw error;}));
          const resolved=await stationCache.get(key).catch(()=>null);
          if(!resolved||resolved.status!=='ready'||!resolved.station){send(response,request,{status:'unavailable',reason:'STATION_UNKNOWN'},200);return;}
          station=resolved.station;
        }
        const current=browseCatalog(station?{...data,station}:data,query);
        send(response,request,{...current,suggestions:suggestCatalogChanges(data,query,current)});
      }
      else if (path.startsWith('/api/listings/')) {
        const id=path.slice('/api/listings/'.length);
        const listing=await findListing(id);
        send(response,request,listing?{status:'ready',mode:'local-snapshot',listing,observedAt:data.observedAt,
          documents:{building:{status:'stored-records',delivery:'in-site'},land:{status:'stored-records',delivery:'in-site'},registry:{status:'external',url:DOCUMENT_LINKS.registry}}}:{status:'missing'},listing?200:404);
      } else {
        const pnu=path.slice('/api/parcels/'.length);
        // 카탈로그에 없는 매물(비서·디스코·경매 등)도 필지 경계를 그릴 수 있도록 pnu 형식만 확인한다.
        if (!/^\d{19}$/.test(pnu)) {send(response,request,{status:'missing'},404);return;}
        if (!parcelCache.has(pnu)) {
          const result=await localRead('parcel',pnu);
          if (result.status==='ready' && !validParcelGeometry(result.geometry)) {send(response,request,{status:'invalid'});return;}
          if (parcelCache.size>=200) parcelCache.delete(parcelCache.keys().next().value);
          parcelCache.set(pnu,result);
        }
        send(response,request,parcelCache.get(pnu));
      }
    } catch {send(response,request,{status:'error',message:'로컬 매물 자료를 불러오지 못했습니다.'},503);}
    return;
  }
  if (path === '/api/onbid' || path === '/api/onbid/map' || path.startsWith('/api/onbid/')) {
    try {
      const url=new URL(request.url,'http://localhost');
      const ONBID_KEYS=['q','prptDivCd','dealType','minPrice','maxPrice','sort','page','size'];
      const onbidPayload=q=>{
        const payload={};
        for(const key of ONBID_KEYS)if(q.get(key)!=null)payload[key]=q.get(key);
        const usages=q.getAll('usage').filter(Boolean);if(usages.length)payload.usage=usages;
        const gus=q.getAll('gu').filter(Boolean);if(gus.length)payload.gu=gus;
        return payload;
      };
      if (path === '/api/onbid') {
        send(response,request,await onbidRead('list',JSON.stringify(onbidPayload(url.searchParams))));
      } else if (path === '/api/onbid/map') {
        const q=url.searchParams, payload={...onbidPayload(q),
          swLng:q.get('swLng'),swLat:q.get('swLat'),neLng:q.get('neLng'),neLat:q.get('neLat')};
        send(response,request,await onbidRead('map',JSON.stringify(payload)));
      } else {
        const docid=decodeURIComponent(path.slice('/api/onbid/'.length));
        send(response,request,await onbidRead('detail',docid));
      }
    } catch { send(response,request,{status:'error',message:'공매 자료를 불러오지 못했습니다.'},503); }
    return;
  }
  if (path === '/api/auctions' || path === '/api/auctions/map' || path.startsWith('/api/auctions/')) {
    try {
      const url=new URL(request.url,'http://localhost');
      const AUCTION_KEYS=['kind','q','dealType','saleKind','minPrice','maxPrice','minArea','maxArea','zone','minFail','maxFail','maxBidRate','saleFrom','saleTo','sort','page','size'];
      const auctionPayload=q=>{
        const payload={};
        for(const key of AUCTION_KEYS)if(q.get(key)!=null)payload[key]=q.get(key);
        const usages=q.getAll('usage').filter(Boolean);if(usages.length)payload.usage=usages;
        const gus=q.getAll('gu').filter(Boolean);if(gus.length)payload.gu=gus;
        return payload;
      };
      if (path === '/api/auctions') {
        send(response,request,await auctionRead('list',JSON.stringify(auctionPayload(url.searchParams))));
      } else if (path === '/api/auctions/map') {
        const q=url.searchParams, payload={...auctionPayload(q),
          swLng:q.get('swLng'),swLat:q.get('swLat'),neLng:q.get('neLng'),neLat:q.get('neLat')};
        send(response,request,await auctionRead('map',JSON.stringify(payload)));
      } else {
        const docid=decodeURIComponent(path.slice('/api/auctions/'.length));
        send(response,request,await auctionDetail(docid));
      }
    } catch { send(response,request,{status:'error',message:'경매 자료를 불러오지 못했습니다.'},503); }
    return;
  }
  if (path === '/api/activity' || path === '/api/recommendations') {
    try {
      let result;
      if (path === '/api/activity') {
        const data=await catalog();
        const total=browseCatalog(data,new URLSearchParams()).totalParcels;
        const inventory=await readOptionalJson('.local/inventory-summary.json');
        const discoActivity=await readOptionalJson('.local/disco-daily/activity.json');
        const tradeUpdatedAt=discoActivity?.runs?.[0]?.completedAt||inventory?.transactionsUpdatedAt||null;
        result={mode:'inventory',listingTotal:total,observedAt:inventory?.observedAt,items:[
          {label:'건축물대장',value:inventory?.buildings??null,unit:'건',updatedAt:inventory?.buildingsUpdatedAt||null,note:'표제부·총괄표제부 보유 기록 합계 · 월별 갱신'},
          {label:'실거래',value:inventory?.transactions??null,unit:'건',updatedAt:tradeUpdatedAt,note:'보유한 실거래 자료'}
        ]};
      } else {
        const query = new URL(request.url, 'http://localhost').searchParams;
        clampCatalogLimit(query,request);
        const data=await catalog(),current=browseCatalog(data,query);
        result={...current,suggestions:suggestCatalogChanges(data,query,current)};
      }
      response.writeHead(200, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff' });
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify(result));
    } catch {
      response.writeHead(503, { 'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store' });
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ status:'error', message:'데이터를 불러오지 못했습니다.' }));
    }
    return;
  }
  const file = files.get(path);
  if (!file) { response.writeHead(404).end('Not found'); return; }
  try {
    const fullPath=join(root,file[0]);
    const stats=await stat(fullPath);
    const {etag,headers}=staticHeaders(file[1],stats);
    if(request.headers['if-none-match']===etag){
      response.writeHead(304,headers);
      response.end();
      return;
    }
    const body = await readFile(fullPath);
    response.writeHead(200, headers);
    response.end(request.method === 'HEAD' ? undefined : body);
  } catch { response.writeHead(500).end('Preview unavailable'); }
}).listen(Number(process.env.TEOJABI_PORT||4173), '127.0.0.1', () => {
  process.stdout.write('Teojabi data service ready\n');
  // 첫 방문 전에 구·동 목록을 미리 만들어 둔다.
  neighborhoodIndex().catch(()=>{});
});

