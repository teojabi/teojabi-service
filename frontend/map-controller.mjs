import { getRuntime, apiFetch } from './api-client.mjs';
import { formatArea } from './area-display.mjs';
let sdkPromise,authError;
export function loadNaverMaps() {
  if(authError)return Promise.reject(new Error(authError));
  if (window.naver?.maps?.Map) return Promise.resolve(window.naver.maps);
  if (sdkPromise) return sdkPromise;
  sdkPromise=new Promise(async(resolve,reject)=>{
    let timer, script;
    const fail=message=>{clearTimeout(timer);script?.remove();sdkPromise=null;reject(new Error(message));};
    try {
      const config=await getRuntime();
      if (!config.clientId) {fail('네이버 지도 키를 연결하면 지도를 볼 수 있어요.');return;}
      window.navermap_authFailure=()=>{
        authError='네이버 지도 인증을 확인해야 해요. 지도 키와 허용 주소 설정 후 새로고침해 주세요.';
        window.dispatchEvent(new CustomEvent('teojabi-map-auth-error',{detail:authError}));
        fail(authError);
      };
      window.teojabiMapReady=()=>{
        if(!window.naver?.maps?.Map){fail('네이버 지도 키의 사용 권한과 허용 주소를 확인해야 합니다.');return;}
        clearTimeout(timer);resolve(window.naver.maps);
      };
      script=document.createElement('script');
      const parameter=config.authMode==='legacy'?'ncpClientId':'ncpKeyId';
      const host=config.authMode==='legacy'?'openapi.map.naver.com':'oapi.map.naver.com';
      script.src=`https://${host}/openapi/v3/maps.js?${parameter}=${encodeURIComponent(config.clientId)}&submodules=panorama&callback=teojabiMapReady`;
      script.onerror=()=>fail('지도를 불러오지 못했어요. 연결 상태를 확인하고 다시 시도해 주세요.');
      timer=setTimeout(()=>fail('지도 응답이 늦어지고 있어요. 다시 시도해 주세요.'),12000);
      document.head.append(script);
    } catch {fail('지도 설정을 불러오지 못했어요.');}
  });
  return sdkPromise;
}
export async function openStreetView(position,label) {
  const previousFocus=document.activeElement;
  const dialog=document.createElement('dialog');dialog.className='street-dialog';
  dialog.setAttribute('aria-label','네이버 거리뷰');
  dialog.innerHTML='<div class="street-head"><div><span class="eyebrow">NAVER STREET VIEW</span><h2>네이버 거리뷰</h2></div><button class="detail-close" aria-label="거리뷰 닫기">×</button></div><p class="street-location"></p><div class="street-stage"><div class="street-canvas"></div><div class="street-map-panel"><div class="street-map" role="region" aria-label="거리뷰 촬영 위치와 보는 방향 지도"></div><div class="street-map-legend"><span>● 현재 촬영 위치 · 부채꼴은 보는 방향</span><span>◆ 매물 위치</span><button type="button" class="street-recenter">현재 위치로</button></div></div></div><p class="street-state" role="status">가까운 거리뷰를 찾고 있어요.</p><p class="street-note">매물 핀 주변의 촬영 지점입니다. 해당 건물의 정면이나 현재 모습과 다를 수 있어요.</p>';
  dialog.querySelector('.street-location').textContent=label;
  document.body.append(dialog);dialog.showModal();
  let n,pano,miniMap,cameraMarker,propertyMarker,timer,observer,closed=false;const listeners=[],winListeners=[],resizeTimers=[];
  const showError=message=>{if(closed)return;dialog.classList.add('unavailable');dialog.querySelector('.street-state').textContent=message;};
  const onAuthFailure=event=>showError(event.detail);
  window.addEventListener('teojabi-map-auth-error',onAuthFailure);
  const cleanup=()=>{
    if(closed)return;closed=true;clearTimeout(timer);observer?.disconnect();
    for(const t of resizeTimers)clearTimeout(t);
    for(const [ev,fn] of winListeners)window.removeEventListener(ev,fn);
    window.removeEventListener('teojabi-map-auth-error',onAuthFailure);
    for(const listener of listeners){try {n?.Event.removeListener(listener);} catch { /* Failed SDK authentication. */ }}
    cameraMarker?.setMap(null);propertyMarker?.setMap(null);
    try {pano?.destroy?.();miniMap?.destroy();} catch { /* Partial SDK initialization. */ }
    dialog.remove();if(previousFocus?.isConnected)previousFocus.focus();
  };
  dialog.querySelector('button').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('close',cleanup,{once:true});
  try {
    n=await loadNaverMaps();if(closed)return cleanup;
    if(!n.Panorama)throw new Error('거리뷰 모듈을 불러오지 못했어요. 페이지를 새로고침해 주세요.');
    // 폰에서 레이아웃이 잡히기 전에 파노라마를 만들면 하얗게 뜨므로, 크기가 생길 때까지 잠깐 기다린다.
    const stage=dialog.querySelector('.street-canvas');
    for(let i=0;i<20&&!closed&&(!stage.clientWidth||!stage.clientHeight);i++)await new Promise(r=>requestAnimationFrame(()=>setTimeout(r,16)));
    if(closed)return cleanup;
    pano=new n.Panorama(stage,{position:new n.LatLng(position.lat,position.lng),pov:{pan:0,tilt:0,fov:100}});
    const point=new n.LatLng(position.lat,position.lng);
    const mapHost=dialog.querySelector('.street-map');
    miniMap=new n.Map(mapHost,{center:point,zoom:18,zoomControl:true,scrollWheel:false});
    propertyMarker=new n.Marker({map:miniMap,position:point,zIndex:1,icon:{content:'<span class="street-property-pin" title="매물 위치">◆</span>',anchor:new n.Point(12,12)}});
    const camera=document.createElement('div');camera.className='street-camera-pin';camera.setAttribute('role','img');
    camera.innerHTML='<svg viewBox="0 0 100 100" aria-hidden="true"><path class="street-camera-cone" d="M50 50 L18 12 A50 50 0 0 1 82 12 Z"/><path class="street-camera-arrow" d="M50 32 L43 46 L57 46 Z"/><circle cx="50" cy="50" r="7"/></svg>';
    cameraMarker=new n.Marker({position:point,zIndex:10,icon:{content:camera,anchor:new n.Point(50,50)}});
    let cameraPosition=null,initialDirectionSet=false;
    const facePropertyInitially=()=>{
      if(closed||initialDirectionSet||!pano.getPanoId())return;
      const look=pano.getProjection()?.fromCoordToPov(point);
      if(!Number.isFinite(look?.pan))return;
      initialDirectionSet=true;
      pano.setPov({...pano.getPov(),pan:look.pan,tilt:0});
    };
    const syncCamera=(follow=false)=>{
      if(closed||!pano.getPanoId())return;
      const actual=pano.getLocation()?.coord||pano.getPosition(),pov=pano.getPov();
      if(!actual||!Number.isFinite(actual.lat())||!Number.isFinite(actual.lng()))return;
      cameraPosition=actual;cameraMarker.setPosition(actual);cameraMarker.setMap(miniMap);
      const heading=((Number(pov?.pan)||0)%360+360)%360;
      camera.querySelector('svg').style.transform=`rotate(${heading}deg)`;
      camera.setAttribute('aria-label',`현재 촬영 위치 · 북쪽 기준 ${Math.round(heading)}도 방향`);
      camera.dataset.heading=String(heading);camera.dataset.lat=String(actual.lat());camera.dataset.lng=String(actual.lng());
      if(follow)miniMap.setCenter(actual);
    };
    dialog.querySelector('.street-recenter').addEventListener('click',()=>{if(cameraPosition)miniMap.setCenter(cameraPosition);});
    for(const event of ['init','pano_changed'])listeners.push(n.Event.addListener(pano,event,()=>{facePropertyInitially();syncCamera(true);}));
    listeners.push(n.Event.addListener(pano,'pov_changed',()=>syncCamera(false)));
    let lastWidth=0,lastHeight=0;
    const resize=()=>{
      if(closed)return;
      const width=stage.clientWidth,height=stage.clientHeight;
      if(!width||!height)return;
      if(width!==lastWidth||height!==lastHeight){lastWidth=width;lastHeight=height;pano.setSize(new n.Size(width,height));}
      miniMap.setSize(new n.Size(mapHost.clientWidth,mapHost.clientHeight));
      if(cameraPosition)miniMap.setCenter(cameraPosition);
    };
    observer=new ResizeObserver(resize);
    observer.observe(stage);
    // 늦게 잡히는 레이아웃·회전에도 하얗게 뜨지 않게 여러 번 강제 리사이즈한다.
    requestAnimationFrame(resize);
    for(const delay of [150,450,900])resizeTimers.push(setTimeout(resize,delay));
    const onWin=()=>resize();winListeners.push(['resize',onWin],['orientationchange',onWin]);window.addEventListener('resize',onWin);window.addEventListener('orientationchange',onWin);
    const status=dialog.querySelector('.street-state');
    listeners.push(n.Event.addListener(pano,'pano_status',value=>{
      clearTimeout(timer);
      if(value==='OK'){dialog.classList.remove('unavailable');status.textContent='거리뷰를 이동하거나 돌리면 지도 위치와 보는 방향도 함께 바뀌어요.';resize();syncCamera(true);}
      else showError('이 위치에서 제공되는 거리뷰를 찾지 못했어요.');
    }));
    timer=setTimeout(()=>{if(!closed)status.textContent='거리뷰 응답이 늦거나 제공 지점이 없습니다. 닫은 뒤 다시 시도해 주세요.';},12000);
  } catch(error) {showError(error.message);}
  return cleanup;
}
// 상세페이지에 작게 펼쳐 보여주는 인라인 네이버 거리뷰. 실패하면 is-empty 상태로 남긴다.
export function mountStreetPreview(host, position) {
  let closed=false,pano=null,n=null,listeners=[],fit=null;
  const empty=()=>{if(!closed)host.classList.add('is-empty');};
  if(!host||!position||position.lat==null||position.lng==null){empty();return ()=>{};}
  host.classList.remove('is-ready','is-empty');
  loadNaverMaps().then(maps=>{
    if(closed||!host.isConnected)return;
    n=maps;
    if(!n.Panorama){empty();return;}
    const point=new n.LatLng(position.lat,position.lng);
    try{pano=new n.Panorama(host,{position:point,pov:{pan:0,tilt:0,fov:100}});}
    catch{empty();return;}
    host.classList.add('is-ready');
    // 폰에서 컨테이너 크기가 늦게 잡혀 하얗게 뜨는 경우를 막는다.
    fit=()=>{if(closed||!pano)return;const w=host.clientWidth,h=host.clientHeight;if(w&&h)pano.setSize(new n.Size(w,h));};
    requestAnimationFrame(fit);setTimeout(fit,200);setTimeout(fit,600);window.addEventListener('resize',fit);
    // 확대 뷰와 동일하게 매물(건물) 방향을 바라본다.
    const face=()=>{if(closed)return;const look=pano.getProjection()?.fromCoordToPov(point);if(Number.isFinite(look?.pan))pano.setPov({...pano.getPov(),pan:look.pan,tilt:0});};
    for(const ev of ['init','pano_changed'])listeners.push(n.Event.addListener(pano,ev,face));
    listeners.push(n.Event.addListener(pano,'pano_status',value=>{if(value!=='OK'){host.classList.remove('is-ready');host.classList.add('is-empty');}}));
  }).catch(empty);
  return ()=>{closed=true;if(fit)window.removeEventListener('resize',fit);try{if(n&&pano)for(const l of listeners)n.Event.removeListener(l);}catch{/* partial SDK */}try{pano?.destroy?.();}catch{/* partial SDK */}};
}
const formatPrice=won=>won>0?`${(won/1e8).toLocaleString('ko-KR',{maximumFractionDigits:2})}억`:'가격 확인 중';
const shortWon=value=>{const n=Number(value);if(!Number.isFinite(n)||n<=0)return '0';if(n>=1e8)return `${(n/1e8).toLocaleString('ko-KR',{maximumFractionDigits:2})}억`;if(n>=1e4)return `${Math.floor(n/1e4).toLocaleString('ko-KR')}만`;return `${n.toLocaleString('ko-KR')}원`;};
// 경매 매각기일·공매 입찰마감을 YYYY-MM-DD로 맞춘다. (공매는 YYYYMMDDHHMI)
const saleDateOf=item=>{
  if(item?.cohort==='auction')return String(item?.auction?.saleDate||'');
  if(item?.cohort==='onbid'){const raw=String(item?.bidEndDt||item?.auction?.saleDate||'');return /^\d{8}/.test(raw)?`${raw.slice(0,4)}-${raw.slice(4,6)}-${raw.slice(6,8)}`:raw;}
  return '';
};
const ddayText=value=>{if(!value)return '';const t=new Date(`${String(value).slice(0,10)}T00:00:00`);if(!Number.isFinite(t.getTime()))return '';const n=Math.ceil((t-Date.now())/86400000);return n>=0?`D-${n}`:'기일 지남';};
export const markerArea=(m2,unit='m2')=>Number.isFinite(m2)&&m2>0?formatArea(m2,unit):'면적 미기재';
export function transactionLabelOffsets(points,occupied,width,height) {
  const boxes=[...occupied],overlap=(a,b)=>Math.max(0,Math.min(a.x+72,b.x+72)-Math.max(a.x,b.x)+8)*Math.max(0,Math.min(a.y+72,b.y+72)-Math.max(a.y,b.y)+8);
  return points.map(point=>{
    if(point.x<0||point.x>width||point.y<0||point.y>height)return {x:0,y:-32};
    let best;
    for(const dy of [-40,-110,45,115,-180,185])for(const dx of [0,-85,85,-165,165]) {
      const cx=Math.max(80,Math.min(width-80,point.x+dx)),cy=Math.max(112,Math.min(height-70,point.y+dy));
      const box={x:cx-36,y:cy-36},score=boxes.reduce((sum,b)=>sum+overlap(box,b)*10000,0)+Math.hypot(cx-point.x,cy-point.y);
      if(!best||score<best.score)best={box,score,offset:{x:cx-point.x,y:cy-point.y}};
    }
    boxes.push(best.box);return best.offset;
  });
}
const haversineMeters=(a,b)=>{const R=6371000,rad=x=>x*Math.PI/180;const dLat=rad(b.lat-a.lat),dLng=rad(b.lng-a.lng);const s=Math.sin(dLat/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(dLng/2)**2;return 2*R*Math.asin(Math.min(1,Math.sqrt(s)));};
export class ListingMap {
  constructor(container,{onSelect,onTransaction,onCommercial,onRedevelop,onMapClick,onMove,onStatus,onMeasure,center,zoom,areaUnit='m2'}={}) {
    this.areaUnit=areaUnit==='pyeong'?'pyeong':'m2';
    this.container=container;this.onSelect=onSelect;this.onMove=onMove;this.onStatus=onStatus;this.onMapClick=onMapClick;this.onMeasure=onMeasure;
    this.onTransaction=onTransaction;this.onCommercial=onCommercial;this.onRedevelop=onRedevelop;this.transactionMarkers=[];this.transactions=[];this.transactionsVisible=true;
    this.commercialMarkers=[];this.commercialAreas=[];this.commercialVisible=false;
    this.redevelopVisible=false;this.redevelopPolygons=[];this.redevelopInfo=null;this.redevelopGroups=null;
    this.center=center;this.zoom=zoom;this.markers=[];this.listeners=[];this.dead=false;this.selected=null;
    this.satellite=false;this.measuring=false;this.measurePath=[];this.measureLine=null;this.measureMarkers=[];this.seoulMask=null;
    this.onAuthFailure=event=>{this.ready=false;this.onStatus?.('error',event.detail);};
    window.addEventListener('teojabi-map-auth-error',this.onAuthFailure);
  }
  async mount(groups,selected,fit=true) {
    try {
      const n=await loadNaverMaps();
      if (this.dead || !this.container.isConnected) return;
      this.n=n;
      this.map=new n.Map(this.container,{center:new n.LatLng(this.center?.lat||37.5665,this.center?.lng||126.978),zoom:this.zoom||12,
        minZoom:9,maxZoom:20,zoomControl:false,mapDataControl:false,scaleControl:true});
      if(authError)throw new Error(authError);
      this.ready=true;
      this.listeners.push(n.Event.addListener(this.map,'idle',()=>{this.layoutTransactions();if(this.commercialVisible)this.renderCommercialMarkers();if(this.redevelopVisible)this.renderRedevelop();this.onMove?.(this.view());}));
      this.listeners.push(n.Event.addListener(this.map,'click',e=>{const c=e&&e.coord?{lat:e.coord.lat(),lng:e.coord.lng()}:null;if(this.measuring){this.addMeasurePoint(c);return;}this.onMapClick?.(c);}));
      this.map.data.setStyle({fillColor:'#93c5fd',fillOpacity:.35,strokeColor:'#2563eb',strokeWeight:3});
      this.resizeObserver=new ResizeObserver(()=>{if(this.ready && !this.dead && this.container.clientWidth)n.Event.trigger(this.map,'resize');});
      this.resizeObserver.observe(this.container);
      this.setGroups(groups,selected,fit);
      if(authError)throw new Error(authError);
      this.ready=true;this.onStatus?.('ready');
    } catch(error) {if(!this.dead){this.ready=false;this.onStatus?.('error',error.message);}}
  }
  icon(item,active,count,top=false,group=null) {
    const element=document.createElement('button');
    element.type='button';element.className=`map-price${active?' active':''}`;
    const price=document.createElement('strong'),area=document.createElement('span'),badge=document.createElement('span');
    price.className='map-pin-price';area.className='map-pin-area';
    badge.className='map-pin-badge';badge.textContent='⭐';badge.setAttribute('aria-hidden','true');
    const label=item.cohort==='auction'?'경매 물건':item.cohort==='onbid'?'공매 물건':item.cohort==='rental'?'임대 매물':'네이버 매물';
    element.title=label;
    if(item.cohort==='rental'){
      const r=item.rental||{};
      element.classList.add('rental-pin');
      price.textContent=r.dealType==='월세'?`보증금 ${shortWon(r.depositWon)}`:`전세 ${shortWon(r.depositWon)}`;
      const monthly=document.createElement('span');monthly.className='map-pin-rent';
      if(r.dealType==='월세')monthly.textContent=`월세 ${shortWon(r.monthlyRentWon)}`;
      const exclusive=Number(r.exclusiveAreaM2)>0?Number(r.exclusiveAreaM2):null;
      const floorArea=Number(r.floorAreaM2)>0?Number(r.floorAreaM2):null;
      const landArea=Number(r.landAreaM2)>0?Number(r.landAreaM2):null;
      const areaText=exclusive!=null?`전용 ${formatArea(exclusive,this.areaUnit)}`:floorArea!=null?`연면적 ${formatArea(floorArea,this.areaUnit)}`:landArea!=null?`대지 ${formatArea(landArea,this.areaUnit)}`:'전용 미기재';
      area.textContent=areaText;
      element.append(price);
      if(r.dealType==='월세'&&r.monthlyRentWon>0)element.append(monthly);
      element.append(area);
      element.setAttribute('aria-label',`임대 매물 ${item.district} ${item.neighborhood||''} ${price.textContent}${r.dealType==='월세'&&r.monthlyRentWon>0?` ${monthly.textContent}`:''}, ${areaText}, 상세 보기`);
      return {content:element,anchor:new this.n.Point(0,5)};
    }
    const dday=ddayText(saleDateOf(item));
    // 일괄매각(경매)은 카드와 같이 사건 전체 최저가·토지 면적 합계로 표시한다. (공매 회차는 합산하지 않음)
    const lots=group?.listings||[];
    const isBundle=item.cohort==='auction'&&item.saleKind==='bundle'&&lots.length>1;
    const landLots=isBundle?lots.filter(r=>r.kind==='land'&&!r.isShare):[];
    const bundleMin=isBundle?(new Set(lots.map(r=>Number(r.auction?.minPrice)||0)).size>1?lots.reduce((s,r)=>s+(Number(r.auction?.minPrice)||0),0):(Number(lots[0]?.auction?.minPrice)||0)):null;
    const bundleArea=landLots.length?landLots.reduce((s,r)=>s+(Number(r.areaM2)||0),0):null;
    const shownPrice=bundleMin!=null?bundleMin:item.priceWon;
    // 공매는 지도에 대지면적 기준으로 표시한다(없으면 목적물 면적).
    const onbidLand=item.cohort==='onbid'&&Number.isFinite(Number(item.landAreaM2))&&Number(item.landAreaM2)>0?Number(item.landAreaM2):null;
    const shownArea=bundleArea!=null?bundleArea:(onbidLand!=null?onbidLand:item.areaM2);
    price.textContent=formatPrice(shownPrice);area.textContent=markerArea(shownArea,this.areaUnit);
    if(item.cohort==='auction'){badge.textContent=`경매${isBundle?' 일괄':''}${dday?` ${dday}`:''}`;element.append(badge);}
    else if(item.cohort==='onbid'){badge.textContent=`공매${dday?` ${dday}`:''}`;element.append(badge);}
    else if(item.cohort==='existing')element.append(badge);
    element.append(price,area);
    element.setAttribute('aria-label',`${label} ${item.district} ${item.neighborhood||''} 매물 ${formatPrice(shownPrice)}, ${area.textContent}${dday?`, ${dday}`:''}, 상세 보기`);
    return {content:element,anchor:new this.n.Point(0,5)};
  }
  transactionIcon(item,index,offset={x:0,y:-40}) {
    const element=document.createElement('button'),price=document.createElement('strong'),area=document.createElement('span');
    element.type='button';element.className='map-price transaction-pin';
    price.className='map-pin-price';area.className='map-pin-area';
    element.title=`실거래가 ${index+1}`;
    price.textContent=formatPrice(item.priceWon);area.textContent=markerArea(item.areaM2,this.areaUnit);
    element.append(price,area);element.setAttribute('aria-label',`실거래 ${index+1} · ${price.textContent}, ${area.textContent}, ${item.dealDate}, 거래 내용 보기`);
    const wrapper=document.createElement('div'),line=document.createElement('span'),dot=document.createElement('span');
    wrapper.className='transaction-marker';line.className='transaction-connector';dot.className='transaction-dot';
    element.style.left=`${offset.x}px`;element.style.top=`${offset.y}px`;
    line.style.width=`${Math.hypot(offset.x,offset.y)}px`;line.style.transform=`rotate(${Math.atan2(offset.y,offset.x)}rad)`;
    line.setAttribute('aria-hidden','true');dot.setAttribute('aria-hidden','true');wrapper.append(line,dot,element);
    return {content:wrapper,anchor:new this.n.Point(0,0)};
  }
  setAreaUnit(unit) {
    this.areaUnit=unit==='pyeong'?'pyeong':'m2';
    if(!this.ready)return;
    this.markers.forEach(({marker,group,top})=>{
      const active=group.listings.some(row=>row.id===this.selected);
      marker.setIcon(this.icon(active&&this.selectedItem?this.selectedItem:group.representative,active,group.listings.length,top,group));
    });
    if(this.extraMarker&&this.selectedItem)this.extraMarker.setIcon(this.icon(this.selectedItem,true,1));
    this.layoutTransactions();
  }
  setTransactions(cases) {
    this.transactions=cases||[];
    for(const {marker} of this.transactionMarkers){this.n.Event.clearInstanceListeners(marker);marker.setMap(null);}
    this.transactionMarkers=[];
    if(!this.map||!this.ready)return;
    for(const [index,item] of this.transactions.entries()) {
      if(!Number.isFinite(item.position?.lat)||!Number.isFinite(item.position?.lng))continue;
      const marker=new this.n.Marker({map:this.transactionsVisible?this.map:null,position:new this.n.LatLng(item.position.lat,item.position.lng),icon:this.transactionIcon(item,index),zIndex:30});
      this.n.Event.addListener(marker,'click',()=>this.onTransaction?.(item.id));
      this.transactionMarkers.push({marker,item});
    }
    this.layoutTransactions();
  }
  layoutTransactions() {
    if(!this.ready||!this.transactionMarkers.length||!this.map.getProjection)return;
    const projection=this.map.getProjection(),point=item=>projection.fromCoordToOffset(new this.n.LatLng(item.position.lat,item.position.lng));
    const width=this.container.clientWidth,height=this.container.clientHeight;
    if(width<160||height<240)return;
    const obstacles=this.visible===false?[]:this.markers.map(({group})=>group.representative);
    if(this.visible!==false&&this.selectedItem)obstacles.push(this.selectedItem);
    const occupied=obstacles.filter(item=>item.position).map(item=>{const p=point(item);return {x:p.x-36,y:p.y-77};});
    const offsets=transactionLabelOffsets(this.transactionMarkers.map(({item})=>point(item)),occupied,width,height);
    this.transactionMarkers.forEach(({marker,item},index)=>marker.setIcon(this.transactionIcon(item,index,offsets[index])));
  }
  setTransactionsVisible(value) {
    this.transactionsVisible=Boolean(value);
    for(const {marker} of this.transactionMarkers)marker.setMap(this.transactionsVisible?this.map:null);
    if(this.transactionsVisible)this.fitTransactions();
  }
  commercialIcon(area) {
    const element=document.createElement('button');
    element.type='button';element.className='map-radar';
    const sales=Number(area.monthlySalesWon)||0;
    const size=Math.round(Math.max(48,Math.min(96,48+Math.log10(sales+1)*6)));
    element.style.width=`${size}px`;element.style.height=`${size}px`;
    const label=document.createElement('span');
    label.className='map-radar-label';
    label.textContent=area.name||'상권';
    label.title=`${area.name}${area.type?` (${area.type})`:''} 정보 보기`;
    label.setAttribute('role','button');
    label.setAttribute('aria-label',`상권 ${area.name} ${area.type||''}, 정보 보기`);
    element.innerHTML='<i class="map-radar-ring r1"></i><i class="map-radar-ring r2"></i><i class="map-radar-ring r3"></i><i class="map-radar-core"></i>';
    element.append(label);
    element.title=`${area.name}${area.type?` (${area.type})`:''}`;
    return {content:element,anchor:new this.n.Point(size/2,size/2)};
  }
  setCommercialAreas(areas) {
    this.commercialAreas=areas||[];
    this.renderCommercialMarkers();
  }
  // 지도 화면(뷰포트)에 보이는 상권만 그린다. 1,650개를 전부 그리면 버벅인다.
  renderCommercialMarkers() {
    for(const {marker} of this.commercialMarkers){this.n.Event.clearInstanceListeners(marker);marker.setMap(null);}
    this.commercialMarkers=[];
    if(!this.map||!this.ready||!this.commercialVisible)return;
    const bounds=this.map.getBounds();
    if(!bounds)return;
    const sw=bounds.getSW(),ne=bounds.getNE(),margin=0.008,maxMarkers=300;
    const visible=[];
    for(const area of this.commercialAreas) {
      if(!Number.isFinite(area.lat)||!Number.isFinite(area.lng))continue;
      if(area.lat<sw.lat()-margin||area.lat>ne.lat()+margin||area.lng<sw.lng()-margin||area.lng>ne.lng()+margin)continue;
      visible.push(area);
      if(visible.length>=maxMarkers)break;
    }
    for(const area of visible) {
      const marker=new this.n.Marker({map:this.map,position:new this.n.LatLng(area.lat,area.lng),icon:this.commercialIcon(area),zIndex:0});
      this.n.Event.addListener(marker,'click',()=>this.onCommercial?.(area));
      this.commercialMarkers.push({marker,area});
    }
  }
  setCommercialVisible(value) {
    this.commercialVisible=Boolean(value);
    this.renderCommercialMarkers();
  }
  fitTransactions() {
    if(!this.ready||!this.transactionsVisible||!this.transactionMarkers.length||!this.selectedItem?.position)return false;
    const bounds=new this.n.LatLngBounds(),position=this.selectedItem.position;
    bounds.extend(new this.n.LatLng(position.lat,position.lng));
    for(const {item} of this.transactionMarkers)bounds.extend(new this.n.LatLng(item.position.lat,item.position.lng));
    this.map.fitBounds(bounds,{top:140,right:100,bottom:100,left:100});return true;
  }
  focusTransaction(id) {
    const found=this.transactionMarkers.find(entry=>entry.item.id===id);
    if(!this.ready||!found)return;
    this.map.setCenter(new this.n.LatLng(found.item.position.lat,found.item.position.lng));
    for(const entry of this.transactionMarkers)entry.marker.setZIndex(entry===found?110:30);
  }
  setGroups(groups,selected,fit=true) {
    if(!this.map||!this.ready)return;
    this.markers.forEach(entry=>{this.n.Event.clearInstanceListeners(entry.marker);entry.marker.setMap(null);});
    this.markers=[];this.groups=groups;this.selected=selected;
    const bounds=new this.n.LatLngBounds();
    for(const [index,group] of groups.entries()) {
      const item=group.representative;
      if(!item.position)continue;
      const point=new this.n.LatLng(item.position.lat,item.position.lng);
      bounds.extend(point);
      const active=group.listings.some(row=>row.id===selected);
      const marker=new this.n.Marker({map:this.visible===false?null:this.map,position:point,icon:this.icon(item,active,group.listings.length,index<5,group),zIndex:active?100:1});
      this.n.Event.addListener(marker,'click',()=>this.onSelect?.(item.id));
      this.markers.push({marker,group,top:index<5});
    }
    if(this.selectedItem?.id===selected)this.select(this.selectedItem,{pan:false});
    if(fit && this.markers.length) {
      if(this.markers.length===1) {this.map.setCenter(bounds.getCenter());this.map.setZoom(16);}
      else this.map.fitBounds(bounds,{top:65,right:70,bottom:70,left:70});
    }
  }
  select(item,{pan=true}={}) {
    if(item?.id!==this.selectedItem?.id)this.setTransactions([]);
    this.selectedItem=item;
    if(!this.map||!this.ready)return;
    if(this.extraMarker){this.n.Event.clearInstanceListeners(this.extraMarker);this.extraMarker.setMap(null);this.extraMarker=null;}
    this.selected=item?.id;
    let found=false;
    for(const {marker,group,top} of this.markers) {
      const active=group.listings.some(row=>row.id===item?.id);
      found ||= active;
      marker.setIcon(this.icon(active?item:group.representative,active,group.listings.length,top,group));marker.setZIndex(active?100:1);
    }
    if(item?.position) {
      const point=new this.n.LatLng(item.position.lat,item.position.lng);
      if(!found)this.extraMarker=new this.n.Marker({map:this.visible===false?null:this.map,position:point,icon:this.icon(item,true,1),zIndex:100});
      if(pan){this.map.setCenter(point);if(this.map.getZoom()<17)this.map.setZoom(17);}
    }
  }
  parcel(geometry,{fitParcel=false}={}) {
    if(!this.map||!this.ready)return;
    this.map.data.forEach(feature=>this.map.data.removeFeature(feature));
    if(!geometry)return;
    // 일괄매각처럼 필지가 여러 개면 하나로 합쳐서(단일 Polygon/MultiPolygon) 표시한다.
    const features=Array.isArray(geometry)?geometry.filter(Boolean):[geometry];
    if(!features.length)return;
    const shapes=features.map(g=>{
      const rings=g.type==='MultiPolygon'?g.coordinates.flat():g.coordinates;
      if(!rings||!rings.length)return null;
      return {type:'Polygon',coordinates:rings};
    }).filter(Boolean);
    if(!shapes.length)return;
    this.map.data.addGeoJson({type:'Feature',properties:{},geometry:shapes.length===1?features[0]:{type:'MultiPolygon',coordinates:shapes.map(s=>s.coordinates)}});
    const bounds=new this.n.LatLngBounds();
    for(const g of features){const rings=g.type==='MultiPolygon'?g.coordinates.flat():g.coordinates;for(const ring of rings)for(const point of ring)bounds.extend(new this.n.LatLng(point[1],point[0]));}
    if(fitParcel||!this.fitTransactions())this.map.fitBounds(bounds,{top:110,right:90,bottom:90,left:90});
  }
  resetView() {if(!this.fitTransactions())this.setGroups(this.groups||[],this.selected,true);}
  // 서울 외곽을 어둡게: 큰 사각형에서 서울 경계를 구멍(hole)으로 뚫어 표시한다.
  async showSeoulMask(){ if(!this.ready||this.seoulMask)return; try{const res=await fetch('./assets/seoul-boundary.json',{cache:'force-cache'});if(!res.ok)return;const geo=await res.json();const geom=geo.features?.[0]?.geometry;if(!geom)return;const polys=geom.type==='Polygon'?[geom.coordinates]:geom.coordinates;const holes=polys.map(poly=>(poly[0]||[]).map(([lng,lat])=>new this.n.LatLng(lat,lng)));const outer=[new this.n.LatLng(33,124),new this.n.LatLng(33,132),new this.n.LatLng(39,132),new this.n.LatLng(39,124)];this.seoulMask=new this.n.Polygon({map:this.map,paths:[outer,...holes],fillColor:'#0B1736',fillOpacity:.45,strokeColor:'#0B1736',strokeWeight:0,clickable:false,zIndex:1});}catch{/* 경계 로드 실패 시 생략 */} }
  toggleSatellite(){ if(!this.ready)return false; this.satellite=!this.satellite; this.map.setMapTypeId(this.satellite?this.n.MapTypeId.HYBRID:this.n.MapTypeId.NORMAL); return this.satellite; }
  toggleMeasure(){ if(!this.ready)return false; this.measuring=!this.measuring; if(!this.measuring)this.clearMeasure(); return this.measuring; }
  clearMeasure(){ if(this.measureLine){this.measureLine.setMap(null);this.measureLine=null;} for(const m of this.measureMarkers)m.setMap(null); this.measureMarkers=[]; this.measurePath=[]; this.onMeasure?.(0); }
  addMeasurePoint(coord){ if(!coord||!this.ready)return; this.measurePath.push(coord); const p=new this.n.LatLng(coord.lat,coord.lng); this.measureMarkers.push(new this.n.Marker({map:this.map,position:p,icon:{content:'<span class="measure-dot"></span>',anchor:new this.n.Point(6,6)},zIndex:120})); if(this.measurePath.length>=2){const path=this.measurePath.map(c=>new this.n.LatLng(c.lat,c.lng));if(this.measureLine)this.measureLine.setPath(path);else this.measureLine=new this.n.Polyline({map:this.map,path,strokeColor:'#dc2626',strokeWeight:3,strokeOpacity:.9});} this.onMeasure?.(this.measureDistance()); }
  measureDistance(){ let total=0; for(let i=1;i<this.measurePath.length;i++)total+=haversineMeters(this.measurePath[i-1],this.measurePath[i]); return total; }
  toggleCadastral(){if(!this.ready)return false;this.cadastralLayer??=new this.n.CadastralLayer();this.cadastralVisible=!this.cadastralVisible;this.cadastralLayer.setMap(this.cadastralVisible?this.map:null);return this.cadastralVisible;}
  redevelopColor(props){
    const label=(props&&props.categoryLabel)||'';
    const byLabel={'신속통합기획':'#ef4444','재개발(도시정비형)':'#e879f9','재개발(주택정비형)':'#60a5fa','재건축(단독)':'#fb923c','재건축(공동)':'#34d399','주거환경개선(관리형)':'#f472b6','주거환경개선(정비형)':'#fdba74','모아타운':'#db2777','가로주택정비사업':'#ec4899','자율주택정비사업':'#f9a8d4','소규모재건축사업':'#c026d3','소규모재개발사업':'#a21caf','장기전세주택':'#0891b2','청년안심주택':'#06b6d4','도심공공주택':'#22d3ee','미리내집':'#67e8f9','재정비촉진지구':'#ea580c','재정비촉진구역':'#f97316','존치정비구역':'#fb923c','존치관리구역':'#fcd34d','공공주택지구조성사업':'#2563eb','도심공공주택복합사업':'#1d4ed8','도시개발사업':'#0d9488','리모델링':'#14b8a6','시장정비사업':'#0f766e','도시재생활성화구역':'#115e59'};
    if(byLabel[label])return byLabel[label];
    const group=(props&&props.categoryGroup)||'';
    return {'정비사업':'#dc2626','소규모정비사업':'#db2777','재정비촉진사업':'#ea580c','역세권사업':'#0891b2','국토부사업':'#2563eb','도시개발사업':'#0d9488'}[group]||'#6b7280';
  }
  escapeText(value){return String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));}
  geoPolygonParts(geometry){if(!geometry)return[];if(geometry.type==='Polygon')return[geometry.coordinates];if(geometry.type==='MultiPolygon')return geometry.coordinates;return[];}
  clearRedevelop(){
    for(const polygon of this.redevelopPolygons){try{this.n.Event.clearInstanceListeners(polygon);polygon.setMap(null);}catch{/* partial SDK */}}
    this.redevelopPolygons=[];
    if(this.redevelopInfo){try{this.redevelopInfo.close();}catch{/* partial SDK */}}
  }
  setRedevelopGroups(groups){this.redevelopGroups=groups&&groups.length?new Set(groups):null;this.redevelopBounds=null;if(this.redevelopVisible)this.renderRedevelop();}
  async toggleRedevelop(){
    if(!this.ready)return false;
    this.redevelopVisible=!this.redevelopVisible;
    if(!this.redevelopVisible){this.redevelopBounds=null;this.clearRedevelop();return false;}
    await this.renderRedevelop();
    return this.redevelopVisible;
  }
  async renderRedevelop(){
    if(!this.ready||!this.redevelopVisible||!this.map||this.redevelopBusy)return;
    const view=this.view();if(!view)return;
    const b=view.bounds;
    if(this.redevelopBounds){const [w,s,e,n]=this.redevelopBounds;if(b[0]>=w&&b[1]>=s&&b[2]<=e&&b[3]<=n&&this.redevelopPolygons.length)return;}
    const padW=(b[2]-b[0])*0.5,padH=(b[3]-b[1])*0.5;
    const query=[b[0]-padW,b[1]-padH,b[2]+padW,b[3]+padH];
    this.redevelopBusy=true;
    try {
      let data=null;
      try{const response=await apiFetch(`/api/redevelop-map?bounds=${encodeURIComponent(query.join(','))}`);data=await response.json();}
      catch{return;}
      if(!this.ready||!this.redevelopVisible)return;
      this.redevelopBounds=query;
      this.clearRedevelop();
      for(const feature of (data.features||[])){
        const props=feature.properties||{};
        if(this.redevelopGroups&&this.redevelopGroups.size&&!this.redevelopGroups.has(props.categoryGroup))continue;
        const color=this.redevelopColor(props);
        const geometry=feature.geometry;
        if(geometry&&geometry.type==='Point'){
          const position=new this.n.LatLng(geometry.coordinates[1],geometry.coordinates[0]);
          const marker=new this.n.Marker({map:this.map,position,zIndex:6,icon:{content:`<span style="display:block;width:12px;height:12px;border-radius:50%;background:${color};border:2px solid #fff;box-shadow:0 0 0 1px ${color}"></span>`,anchor:new this.n.Point(7,7)}});
          this.n.Event.addListener(marker,'click',()=>this.showRedevelopInfo(position,props));
          this.redevelopPolygons.push(marker);
          continue;
        }
        for(const rings of this.geoPolygonParts(geometry)){
          const paths=rings.map(ring=>ring.map(point=>new this.n.LatLng(point[1],point[0])));
          const polygon=new this.n.Polygon({map:this.map,paths,fillColor:color,fillOpacity:0.18,strokeColor:color,strokeWeight:2,strokeOpacity:0.85,clickable:true,zIndex:5});
          this.n.Event.addListener(polygon,'click',(event)=>this.showRedevelopInfo(event?.coord||paths[0][0],props));
          this.redevelopPolygons.push(polygon);
        }
      }
    } finally { this.redevelopBusy=false; }
  }
  showRedevelopInfo(position,props){
    if(this.onRedevelop){this.onRedevelop(props);return;}
    if(!this.n?.InfoWindow||!position)return;
    this.redevelopInfo??=new this.n.InfoWindow({content:'',borderWidth:0,backgroundColor:'#fff',pixelOffset:new this.n.Point(0,-8),disableAnchor:false});
    const e=this.escapeText,rows=['<b style="font-size:14px">'+e(props.name||'정비구역')+'</b>',
      props.categoryLabel?'<span style="color:#6b7280">'+e(props.categoryLabel)+(props.categoryGroup?' · '+e(props.categoryGroup):'')+'</span>':'',
      props.stage?'단계: '+e(props.stage):'',
      Number.isFinite(props.households)?'공급: '+Number(props.households).toLocaleString('ko-KR')+'세대':'',
      props.implementer?'시행: '+e(props.implementer):'',
      Number.isFinite(props.areaM2)?'면적: '+Math.round(props.areaM2).toLocaleString('ko-KR')+'㎡':''].filter(Boolean);
    this.redevelopInfo.setContent('<div style="padding:10px 12px;line-height:1.5;font-size:12px;max-width:240px">'+rows.join('<br>')+'</div>');
    this.redevelopInfo.open(this.map,position);
  }
  setVisible(value){this.visible=Boolean(value);if(!this.ready)return;for(const {marker} of this.markers)marker.setMap(this.visible?this.map:null);this.extraMarker?.setMap(this.visible?this.map:null);this.layoutTransactions();}
  view() {
    if(!this.map||!this.ready)return null;
    const center=this.map.getCenter(),bounds=this.map.getBounds(),sw=bounds.getSW(),ne=bounds.getNE();
    return {center:{lat:center.lat(),lng:center.lng()},zoom:this.map.getZoom(),bounds:[sw.lng(),sw.lat(),ne.lng(),ne.lat()]};
  }
  destroy() {
    this.dead=true;this.resizeObserver?.disconnect();
    window.removeEventListener('teojabi-map-auth-error',this.onAuthFailure);
    for(const {marker} of [...this.markers,...this.transactionMarkers,...this.commercialMarkers]) {
      try {this.n.Event.clearInstanceListeners(marker);marker.setMap(null);} catch { /* Failed SDK authentication. */ }
    }
    for(const listener of this.listeners) {
      try {this.n?.Event.removeListener(listener);} catch { /* Failed SDK authentication. */ }
    }
    try {this.extraMarker?.setMap(null);} catch { /* Failed SDK authentication. */ }
    try {this.map?.destroy();} catch { /* An SDK authentication failure may leave a partial instance. */ }
  }
}
