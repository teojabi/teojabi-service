// vworld-scene.mjs — 3D 매스용 VWorld 프록시 (beta-service 측).
//   필지(연속지적도) + 법정동 경계 + 주변 건물(건물통합정보) + 도로중심선을 서버측에서 조회.
//   VWorld 키는 teojabi.com 도메인 등록된 개발키. 운영 전 VWORLD_KEY 환경변수로 교체/회전 권장.
import https from 'node:https';

const VWORLD_KEY = process.env.VWORLD_KEY || '5DC81489-6568-473C-BB3D-3D2C651F18DD';
const VWORLD_DOMAIN = process.env.VWORLD_DOMAIN || 'teojabi.com';
const WEBMERC = 20037508.342789244;
const FETCH_RADIUS_M = 200; // 동 단위 근사: 필지 중심 ±200m

const lonLatTo3857 = (lon, lat) => [lon * WEBMERC / 180, Math.log(Math.tan((90 + lat) * Math.PI / 360)) * WEBMERC / Math.PI];
const m3857ToLonLat = (x, y) => [x / WEBMERC * 180, Math.atan(Math.sinh(y / WEBMERC * Math.PI)) * 180 / Math.PI];

function httpsGet(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'teojabi-massing/1.0' } }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location && redirects < 3) {
        res.resume();
        resolve(httpsGet(new URL(res.headers.location, url).toString(), redirects + 1));
        return;
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('vworld timeout')));
  });
}
async function httpsJson(url) {
  try { return JSON.parse(await httpsGet(url)); } catch { return null; }
}
function httpsGetBuffer(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'teojabi-massing/1.0' } }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location && redirects < 3) {
        res.resume();
        resolve(httpsGetBuffer(new URL(res.headers.location, url).toString(), redirects + 1));
        return;
      }
      if (code !== 200) { res.resume(); reject(new Error('vworld image ' + code)); return; }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('vworld image timeout')));
  });
}
// WMS 1장 지도 이미지(PNG). bbox는 lon/lat.
export async function getBasemap(minLon, minLat, maxLon, maxLat, w = 1024, h = 1024) {
  const bbox = `${minLat},${minLon},${maxLat},${maxLon}`; // WMS 1.3.0 / EPSG:4326 은 lat,lon 순서
  const u = `https://api.vworld.kr/req/wms?service=WMS&request=GetMap&version=1.3.0`
    + `&layers=lt_c_landinfobasemap&styles=&crs=EPSG:4326&bbox=${bbox}`
    + `&width=${w}&height=${h}&format=image/png&transparent=false`
    + `&key=${VWORLD_KEY}&domain=${VWORLD_DOMAIN}`;
  return await httpsGetBuffer(u);
}

async function geocode(address) {
  for (const type of ['PARCEL', 'ROAD']) {
    const u = `https://api.vworld.kr/req/address?service=address&request=getcoord&version=2.0&crs=epsg:4326`
      + `&address=${encodeURIComponent(address)}&format=json&type=${type}&key=${VWORLD_KEY}&domain=${VWORLD_DOMAIN}`;
    const j = await httpsJson(u);
    if (j && j.response && j.response.status === 'OK') {
      const p = j.response.result.point;
      const lc = j.response.refined && j.response.refined.structure && j.response.refined.structure.level4LC;
      return { lat: Number(p.y), lng: Number(p.x), pnu: /^\d{19}$/.test(lc || '') ? lc : null };
    }
  }
  return null;
}

function parseCoords(s) {
  return String(s).trim().split(/\s+/).map((pair) => {
    const [x, y] = pair.split(',').map(Number);
    return (Number.isFinite(x) && Number.isFinite(y)) ? [x, y] : null;
  }).filter(Boolean);
}
function pointInRing(px, py, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    const intersect = ((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / (yj - yi) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}
function ringArea3857(ring) { let a = 0; for (let i = 0; i < ring.length; i++) { const [x1, y1] = ring[i], [x2, y2] = ring[(i + 1) % ring.length]; a += x1 * y2 - x2 * y1; } return Math.abs(a) / 2; }
function ringCentroid3857(ring) { let x = 0, y = 0; for (const p of ring) { x += p[0]; y += p[1]; } return [x / ring.length, y / ring.length]; }
function field(block, tag) {
  const m = new RegExp(`<(?:\\w+:)?${tag}>([^<]*)</(?:\\w+:)?${tag}>`).exec(block);
  return m ? m[1].trim() : null;
}
function parseFeatures(xml) {
  const out = [];
  const re = /<gml:featureMember[\s\S]*?<\/gml:featureMember>|<wfs:member[\s\S]*?<\/wfs:member>/g;
  let m;
  while ((m = re.exec(xml))) {
    const b = m[0];
    const om = /<gml:outerBoundaryIs>[\s\S]*?<gml:coordinates[^>]*>([\s\S]*?)<\/gml:coordinates>/.exec(b);
    if (!om) continue;
    const ring = parseCoords(om[1]);
    if (ring.length < 3) continue;
    out.push({
      ring, pnu: field(b, 'pnu'), hg: field(b, 'hg'), floors: field(b, 'ground_floor_co'),
      name: field(b, 'buld_nm'), jibun: field(b, 'jibun'), addr: field(b, 'addr'), use: field(b, 'buld_prpos_code'),
    });
  }
  return out;
}
function parseDong(xml) {
  const out = [];
  const fre = /<gml:featureMember[\s\S]*?<\/gml:featureMember>/g;
  let m;
  while ((m = fre.exec(xml))) {
    const b = m[0];
    const rings = [];
    const ore = /<gml:outerBoundaryIs>[\s\S]*?<gml:coordinates[^>]*>([\s\S]*?)<\/gml:coordinates>/g;
    let om;
    while ((om = ore.exec(b))) { const pts = parseCoords(om[1]); if (pts.length >= 3) rings.push(pts); }
    if (rings.length) out.push({ rings, name: field(b, 'emd_kor_nm') || field(b, 'full_nm') || '' });
  }
  return out;
}
function parseLines(xml) {
  const out = [];
  const fre = /<gml:featureMember[\s\S]*?<\/gml:featureMember>/g;
  let m;
  while ((m = fre.exec(xml))) {
    const b = m[0];
    const widthM = Number(field(b, 'rvwd')) || null;
    const lre = /<gml:LineString>[\s\S]*?<gml:coordinates[^>]*>([\s\S]*?)<\/gml:coordinates>/g;
    let lm;
    while ((lm = lre.exec(b))) { const pts = parseCoords(lm[1]); if (pts.length >= 2) out.push({ line: pts, widthM }); }
  }
  return out;
}

const reqWfs = (typeName, params = '') =>
  httpsGet(`https://api.vworld.kr/req/wfs?service=WFS&version=1.1.0&request=GetFeature&typeName=${typeName}&${params}&key=${VWORLD_KEY}&domain=${VWORLD_DOMAIN}`);
const nedWfs = (typeName, params = '') =>
  httpsGet(`https://api.vworld.kr/ned/wfs/BldgisSpceService?service=WFS&version=1.1.0&request=GetFeature&typeName=${typeName}&${params}&key=${VWORLD_KEY}&domain=${VWORLD_DOMAIN}`);

async function findParcel(pnu, center) {
  if (pnu) {
    try {
      const fs = parseFeatures(await reqWfs('lp_pa_cbnd_bubun', `CQL_FILTER=${encodeURIComponent(`pnu='${pnu}'`)}&maxFeatures=1`));
      const hit = fs.find((f) => f.pnu === pnu) || fs[0];
      if (hit) return hit;
    } catch (_e) { /* fallthrough */ }
  }
  if (center) {
    const [cx, cy] = lonLatTo3857(center.lng, center.lat);
    const d = 12;
    const fs = parseFeatures(await reqWfs('lp_pa_cbnd_bubun', `bbox=${cx - d},${cy - d},${cx + d},${cy + d}&maxFeatures=40`));
    if (fs.length) {
      // 클릭 지점을 실제로 포함하는 필지 우선(여러 개면 면적 최소)
      const inside = fs.filter((f) => pointInRing(cx, cy, f.ring));
      if (inside.length) { inside.sort((a, b) => ringArea3857(a.ring) - ringArea3857(b.ring)); return inside[0]; }
      // 포함하는 필지가 없으면 중심이 가장 가까운 필지
      let best = null, bd = Infinity;
      for (const f of fs) { const c = ringCentroid3857(f.ring); const dd = (c[0] - cx) * (c[0] - cx) + (c[1] - cy) * (c[1] - cy); if (dd < bd) { bd = dd; best = f; } }
      return best || fs[0];
    }
  }
  return null;
}

export async function buildScene(q, centerOpt) {
  q = String(q || '').trim();
  let pnu = null, center = null, addr = q;
  if (/^\d{19}$/.test(q)) { pnu = q; }
  else if (centerOpt && Number.isFinite(centerOpt.lat) && Number.isFinite(centerOpt.lng)) { center = { lat: Number(centerOpt.lat), lng: Number(centerOpt.lng) }; addr = '선택한 위치'; }
  else if (q) {
    const g = await geocode(q);
    if (!g) return { status: 'not_found', message: '주소를 찾지 못했습니다. 도로명 주소로 다시 시도하세요.' };
    center = { lat: g.lat, lng: g.lng }; pnu = g.pnu;
  } else return { status: 'empty', message: '주소 또는 위치가 필요합니다.' };

  const parcelFeat = await findParcel(pnu, center);
  if (!parcelFeat) return { status: 'no_parcel', message: '해당 위치의 필지 경계를 찾지 못했습니다.' };

  // 필지 bbox(3857) → 동 단위 fetch 박스
  const xs = parcelFeat.ring.map((p) => p[0]);
  const ys = parcelFeat.ring.map((p) => p[1]);
  const pcx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const pcy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const R = FETCH_RADIUS_M;
  const bb = `${pcx - R},${pcy - R},${pcx + R},${pcy + R}`;
  const toRing = (r) => r.map(([x, y]) => m3857ToLonLat(x, y));
  const swLL = m3857ToLonLat(pcx - R, pcy - R), neLL = m3857ToLonLat(pcx + R, pcy + R);
  const bboxOut = { minLon: swLL[0], minLat: swLL[1], maxLon: neLL[0], maxLat: neLL[1] };

  // 법정동 경계
  let dongRings = [], dongName = '';
  try {
    const feats = parseDong(await reqWfs('lt_c_ademd', `bbox=${pcx - 3},${pcy - 3},${pcx + 3},${pcy + 3}&maxFeatures=1`));
    if (feats.length) { dongRings = feats[0].rings.map(toRing); dongName = feats[0].name || ''; }
  } catch (_e) { /* skip */ }

  // 주변 건물
  let rawBuildings = [];
  try { rawBuildings = parseFeatures(await nedWfs('dt_d010', `bbox=${bb}&maxFeatures=1000`)); } catch (_e) { /* skip */ }

  // 도로중심선
  let rawRoads = [];
  try { rawRoads = parseLines(await reqWfs('lt_l_n3a0020000', `bbox=${bb}&maxFeatures=500`)); } catch (_e) { /* skip */ }

  const pnuOut = pnu || parcelFeat.pnu || null;
  const buildings = rawBuildings
    .filter((b) => !pnuOut || b.pnu !== pnuOut)
    .map((b) => {
      const h = Number(b.hg) || 0, fl = Number(b.floors) || 0;
      const heightM = h > 0 ? h : (fl > 0 ? +(fl * 3.3).toFixed(1) : null);
      return { ring: toRing(b.ring), heightM, floors: fl, name: b.name || '', pnu: b.pnu || null, heightEstimated: !(h > 0) };
    })
    .filter((b) => b.heightM && b.ring.length >= 3);

  const roads = rawRoads
    .map((r) => ({ line: toRing(r.line), widthM: r.widthM && r.widthM > 1 && r.widthM < 80 ? r.widthM : null }))
    .filter((r) => r.line.length >= 2);

  return {
    status: 'ready',
    pnu: pnuOut,
    address: parcelFeat.addr || parcelFeat.jibun || addr,
    parcel: toRing(parcelFeat.ring),
    dong: { name: dongName, rings: dongRings },
    buildings,
    roads,
    bbox: bboxOut,
  };
}
