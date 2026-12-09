// massing-inline.mjs — 신축검토(site-view) 안에서 3D 지도를 '뷰 모드'로 띄우는 모듈
//   VWorld SDK는 신축검토 HTML <head>에 정적으로 포함(document.write 때문에 동적 주입 불가).
const FLOOR_H = 3.3;

let sdkPromise = null;
function loadSDK() {
  if (window.vw) return Promise.resolve();
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise((resolve, reject) => {
    let n = 0;
    const t = setInterval(() => {
      n += 1;
      if (window.vw) { clearInterval(t); resolve(); }
      else if (n > 160) { clearInterval(t); reject(new Error('VWorld SDK 없음')); }
    }, 50);
  });
  sdkPromise.catch(() => { sdkPromise = null; });
  return sdkPromise;
}

const S = { inited: false, overlay: null, map: null, viewer: null, parcels: [], opts: {}, drawn: [], hideSel: false, hiddenFeatures: [], _hidT: null };

function centroid(ring) { let x = 0, y = 0; for (let i = 0; i < ring.length; i++) { x += ring[i][0]; y += ring[i][1]; } return [x / ring.length, y / ring.length]; }
function scaleRing(ring, f) { const c = centroid(ring); return ring.map(p => [c[0] + (p[0] - c[0]) * f, c[1] + (p[1] - c[1]) * f]); }
function flat(ring) { const a = []; for (let i = 0; i < ring.length; i++) a.push(ring[i][0], ring[i][1]); return a; }
function closedHeights(ring, h) { const a = []; for (let i = 0; i < ring.length; i++) a.push(ring[i][0], ring[i][1], h); a.push(ring[0][0], ring[0][1], h); return Cesium.Cartesian3.fromDegreesArrayHeights(a); }

export function unionLoops(rings, r) {
  r = r || 6;
  const ck = p => Number(p[0]).toFixed(r) + ',' + Number(p[1]).toFixed(r);
  const cnt = new Map(), edges = [], coordOf = new Map();
  for (const ring of rings) {
    if (!ring || ring.length < 3) continue;
    const rr = ring.slice();
    if (ck(rr[0]) !== ck(rr[rr.length - 1])) rr.push(rr[0]);
    for (let i = 0; i < rr.length - 1; i++) {
      const a = rr[i], b = rr[i + 1], ka = ck(a), kb = ck(b);
      if (ka === kb) continue;
      coordOf.set(ka, [Number(a[0]), Number(a[1])]);
      coordOf.set(kb, [Number(b[0]), Number(b[1])]);
      const key = ka < kb ? ka + '|' + kb : kb + '|' + ka;
      cnt.set(key, (cnt.get(key) || 0) + 1);
      edges.push({ ka, kb, key });
    }
  }
  const kept = edges.filter(e => cnt.get(e.key) === 1);
  kept.forEach((e, i) => { e.idx = i; });
  const vAdj = new Map();
  for (const e of kept) {
    if (!vAdj.has(e.ka)) vAdj.set(e.ka, []);
    if (!vAdj.has(e.kb)) vAdj.set(e.kb, []);
    vAdj.get(e.ka).push({ e, other: e.kb });
    vAdj.get(e.kb).push({ e, other: e.ka });
  }
  const used = new Set(), loops = [];
  for (const e0 of kept) {
    if (used.has(e0.idx)) continue;
    const startKey = e0.ka;
    const loop = [coordOf.get(startKey)];
    used.add(e0.idx);
    let cur = e0.kb, guard = 0;
    loop.push(coordOf.get(cur));
    while (cur !== startKey && guard++ < 100000) {
      const cands = (vAdj.get(cur) || []).filter(x => !used.has(x.e.idx));
      if (!cands.length) break;
      used.add(cands[0].e.idx);
      cur = cands[0].other;
      loop.push(coordOf.get(cur));
    }
    if (loop.length >= 4) loops.push(loop);
  }
  return loops;
}

export function ringAreaM2(ring, cxg, cyg) {
  const mLat = 111320, mLng = 111320 * Math.cos(cyg * Math.PI / 180);
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    const x1 = (p[0] - cxg) * mLng, y1 = (p[1] - cyg) * mLat;
    const x2 = (q[0] - cxg) * mLng, y2 = (q[1] - cyg) * mLat;
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

export function insetLoop(loop, s, cxg, cyg) {
  const mLat = 111320, mLng = 111320 * Math.cos(cyg * Math.PI / 180);
  const pts = [];
  for (const p of loop) pts.push({ x: (p[0] - cxg) * mLng, y: (p[1] - cyg) * mLat });
  const n0 = pts.length;
  if (n0 > 1) { const a = pts[0], b = pts[n0 - 1]; if (Math.abs(a.x - b.x) < 1e-6 && Math.abs(a.y - b.y) < 1e-6) pts.pop(); }
  const n = pts.length;
  if (n < 3) return null;
  let A = 0;
  for (let i = 0; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n]; A += a.x * b.y - b.x * a.y; }
  const ccw = A > 0;
  const L = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    let dx = b.x - a.x, dy = b.y - a.y; const len = Math.hypot(dx, dy) || 1; dx /= len; dy /= len;
    const nx = ccw ? -dy : dy, ny = ccw ? dx : -dx;
    L.push({ px: a.x + nx * s, py: a.y + ny * s, dx, dy });
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const f = L[(i - 1 + n) % n], e = L[i];
    const den = f.dx * e.dy - f.dy * e.dx;
    if (Math.abs(den) < 1e-9) { out.push([e.px, e.py]); continue; }
    const t = ((e.px - f.px) * e.dy - (e.py - f.py) * e.dx) / den;
    out.push([f.px + t * f.dx, f.py + t * f.dy]);
  }
  let A2 = 0;
  for (let i = 0; i < n; i++) { const a = out[i], b = out[(i + 1) % n]; A2 += a[0] * b[1] - b[0] * a[1]; }
  if ((A2 > 0) !== ccw || Math.abs(A2) < 1) return null;
  return out.map(q => [cxg + q[0] / mLng, cyg + q[1] / mLat]);
}

export async function mount(wrap, parcels, opts) {
  S.parcels = Array.isArray(parcels) ? parcels.filter(r => r && r.length >= 3) : [];
  S.opts = Object.assign({}, opts || {});
  await loadSDK();
  if (!S.overlay) buildOverlay(wrap);
  S.overlay.style.display = 'block';
  if (S.viewer) drawAll(true);
  return S.overlay;
}

export function update(parcels, opts) {
  if (Array.isArray(parcels)) S.parcels = parcels.filter(r => r && r.length >= 3);
  if (opts) S.opts = Object.assign({}, S.opts, opts);
  if (S.viewer) drawAll(false);
  if (S.hideSel) { clearTimeout(S._hidT); S._hidT = setTimeout(hideSelectedBuilding, 1400); }
}

export function unmount() { if (S.overlay) S.overlay.style.display = 'none'; }

export function setExisting(hide) {
  S.hideSel = hide !== false;
  clearTimeout(S._hidT);
  if (!S.hideSel) { restoreFeatures(); return; }
  S._hidT = setTimeout(hideSelectedBuilding, 1400);
}

function restoreFeatures() {
  for (const f of S.hiddenFeatures) { try { f.show = true; } catch (e) {} }
  S.hiddenFeatures = [];
}

function hideSelectedBuilding() {
  const v = S.viewer;
  if (!v || !S.hideSel) return;
  const scene = v.scene;
  restoreFeatures();
  const saved = [];
  for (const d of S.drawn) { try { if (typeof d.show !== 'undefined') { saved.push([d, d.show]); d.show = false; } } catch (e) {} }
  const found = [];
  for (const ring of S.parcels) {
    if (!ring || ring.length < 3) continue;
    const c = centroid(ring);
    let baseH = 0;
    try { const gh = v.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(c[0], c[1])); if (gh != null && isFinite(gh)) baseH = gh; } catch (e) {}
    const pts = [[c[0], c[1]]];
    const step = Math.max(1, Math.floor(ring.length / 8));
    for (let i = 0; i < ring.length; i += step) pts.push([c[0] + (ring[i][0] - c[0]) * 0.55, c[1] + (ring[i][1] - c[1]) * 0.55]);
    for (const pt of pts) {
      try {
        const w = Cesium.SceneTransforms.wgs84ToWindowCoordinates(scene, Cesium.Cartesian3.fromDegrees(pt[0], pt[1], baseH + 3));
        if (!w) continue;
        if (w.x < 0 || w.y < 0 || w.x > scene.canvas.clientWidth || w.y > scene.canvas.clientHeight) continue;
        const picked = scene.pick(new Cesium.Cartesian2(w.x, w.y));
        if (picked && picked instanceof Cesium.Cesium3DTileFeature && found.indexOf(picked) < 0) found.push(picked);
      } catch (e) {}
    }
  }
  for (const pair of saved) { try { pair[0].show = pair[1]; } catch (e) {} }
  for (const f of found) { try { f.show = false; S.hiddenFeatures.push(f); } catch (e) {} }
}

function buildOverlay(wrap) {
  const ov = document.createElement('div');
  ov.style.cssText = 'position:absolute;inset:0;z-index:20;background:#eef2f8';
  if (wrap && getComputedStyle(wrap).position === 'static') wrap.style.position = 'relative';
  const inner = document.createElement('div');
  inner.id = 'tj3d-inline';
  inner.style.cssText = 'position:absolute;inset:0';
  ov.appendChild(inner);
  (wrap || document.body).appendChild(ov);
  S.overlay = ov;
  const options = {
    mapId: 'tj3d-inline',
    initPosition: new window.vw.CameraPosition(new window.vw.CoordZ(126.978, 37.5665, 700), new window.vw.Direction(0, -55, 0)),
    logo: true, navigation: false
  };
  window.vw.ws3dInitCallBack = function () {
    try { S.viewer = window.ws3d.viewer; } catch (e) {}
    S.inited = true;
    drawAll(true);
    if (S.hideSel) { clearTimeout(S._hidT); S._hidT = setTimeout(hideSelectedBuilding, 1500); }
    setTimeout(function () { try { drawAll(true); } catch (e) {} }, 700);
    [1500, 3000, 5000].forEach(function (t) { setTimeout(function () { try { drawAll(false); } catch (e) {} }, t); });
  };
  try {
    S.map = new window.vw.Map();
    S.map.setOption(options);
    S.map.start();
  } catch (e) { /* noop */ }
}

function drawAll(fly) {
  const v = S.viewer;
  if (!v) return;
  for (const d of S.drawn) { try { v.entities.remove(d); } catch (e) {} }
  S.drawn = [];
  const far = Number(S.opts.far) || 250;
  const bcr = Math.max(10, Math.min(90, Number(S.opts.bcr) || 60));
  const hlim = Number(S.opts.height) || 0;
  let focus = null;
  for (const ring of S.parcels) {
    if (!ring || ring.length < 3) continue;
    const f = flat(ring), closed = f.concat([ring[0][0], ring[0][1]]);
    S.drawn.push(v.entities.add({ polyline: { positions: Cesium.Cartesian3.fromDegreesArray(closed), width: 3.5, material: Cesium.Color.fromCssColorString('#1d4ed8'), clampToGround: true } }));
    const parcelPoly = v.entities.add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(f), material: Cesium.Color.fromCssColorString('#3b82f6').withAlpha(0.16), classificationType: Cesium.ClassificationType.TERRAIN } });
    S.drawn.push(parcelPoly); if (!focus) focus = parcelPoly;
  }
  const scaleF = Math.sqrt(bcr / 100);
  const floors = Math.max(1, Number(S.opts.floors) || Math.floor(far / Math.max(bcr, 1)));
  const h = floors * FLOOR_H;
  let gx = 0, gy = 0, gc = 0;
  for (const ring of S.parcels) { for (const p of ring) { gx += p[0]; gy += p[1]; gc++; } }
  const cxg = gc ? gx / gc : 0, cyg = gc ? gy / gc : 0;
  const exact = S.parcels.filter(r => r && r.length >= 3);
  let loops = exact.length > 1 ? unionLoops(exact, 6) : [];
  if (!loops.length) loops = exact.map(r => r.slice());
  let mbase = 0;
  try { const gh = v.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(cxg, cyg)); if (gh != null && isFinite(gh)) mbase = gh; } catch (e) {}
  mbase += 0.4;
  const massCol = '#2f6bff', edgeCol = '#1e3a8a';
  const setback = Math.max(0, Number(S.opts.setback) || 0);
  const feet = [];
  for (const loop of loops) {
    let foot = null;
    if (setback > 0) foot = insetLoop(loop, setback, cxg, cyg);
    if (!foot) foot = loop.map(p => [cxg + (p[0] - cxg) * scaleF, cyg + (p[1] - cyg) * scaleF]);
    if (foot && foot.length >= 3) feet.push(foot);
  }
  if (setback > 0 && feet.length) {
    const totalA = loops.reduce((s, l) => s + ringAreaM2(l, cxg, cyg), 0);
    const allowed = totalA * bcr / 100;
    const insetA = feet.reduce((s, f) => s + ringAreaM2(f, cxg, cyg), 0);
    if (insetA > allowed && insetA > 0) {
      const f = Math.sqrt(allowed / insetA);
      for (const foot of feet) { for (let i = 0; i < foot.length; i++) foot[i] = [cxg + (foot[i][0] - cxg) * f, cyg + (foot[i][1] - cyg) * f]; }
    }
  }
  for (const foot of feet) {
    S.drawn.push(v.entities.add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(foot)), height: mbase, extrudedHeight: mbase + h, material: Cesium.Color.fromCssColorString(massCol).withAlpha(0.72) } }));
    S.drawn.push(v.entities.add({ polyline: { positions: closedHeights(foot, mbase + h), width: 2, material: Cesium.Color.fromCssColorString(edgeCol) } }));
  }
  if (fly !== false && S.parcels.length) {
    let mnx = 1e9, mny = 1e9, mxx = -1e9, mxy = -1e9;
    for (const ring of S.parcels) { for (const p of ring) { if (p[0] < mnx) mnx = p[0]; if (p[0] > mxx) mxx = p[0]; if (p[1] < mny) mny = p[1]; if (p[1] > mxy) mxy = p[1]; } }
    const clat = (mny + mxy) / 2, clon = (mnx + mxx) / 2;
    const spanM = Math.max((mxx - mnx) * 111000 * Math.cos(clat * Math.PI / 180), (mxy - mny) * 111000, 25);
    let baseH = 0; try { const gh = v.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(clon, clat)); if (gh != null && isFinite(gh)) baseH = gh; } catch (e) {}
    const D = Math.max(32, Math.min(600, spanM * 0.55 + 12));
    const pitchDeg = 56;
    const H = D * Math.tan(pitchDeg * Math.PI / 180);
    const dLat = D / 111000;
    try { v.camera.flyTo({ destination: Cesium.Cartesian3.fromDegrees(clon, clat - dLat, baseH + H), orientation: { heading: 0, pitch: Cesium.Math.toRadians(-pitchDeg), roll: 0 }, duration: 1.2 }); } catch (e) {}
  }
}
