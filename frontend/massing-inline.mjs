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

const S = { inited: false, overlay: null, map: null, viewer: null, parcels: [], opts: {}, drawn: [], hideSel: false, hiddenFeatures: [], _hidT: null, massFoot: null, massH: null, massCanvas: null, massWrap: null, jump: true, cover: null, tone: 0.5, toneCtl: null, tonePanel: null };

function optimizeViewer(v) {
  if (!v) return;
  try {
    const sc = v.scene;
    try { if (typeof v.resolutionScale === 'number') v.resolutionScale = 1.0; } catch (e) {}
    try { if ('resolutionScale' in sc) sc.resolutionScale = 1.0; } catch (e) {}
    try { sc.globe.enableLighting = false; } catch (e) {}
    try { sc.globe.showGroundAtmosphere = true; } catch (e) {}
    try { sc.fog.enabled = true; } catch (e) {}
    try { sc.skyAtmosphere.show = true; } catch (e) {}
    try { sc.sun.show = true; } catch (e) {}
    try { sc.moon.show = true; } catch (e) {}
    try { sc.postProcessStages.fxaa.enabled = false; } catch (e) {}
    try { sc.postProcessStages.bloom.enabled = false; } catch (e) {}
    try { sc.shadows = false; } catch (e) {}
    try {
      const prims = sc.primitives;
      for (let i = 0; i < prims.length; i++) {
        const p = prims.get(i);
        if (p && typeof Cesium !== 'undefined' && p instanceof Cesium.Cesium3DTileset) {
          if (typeof p.maximumScreenSpaceError === 'number') p.maximumScreenSpaceError = 16;
          try { p.preloadWhenHidden = false; } catch (e) {}
        }
      }
    } catch (e) {}
  } catch (e) {}
}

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

function convexHull(points) {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const pt of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], pt) <= 0) lower.pop(); lower.push(pt); }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) { const pt = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pt) <= 0) upper.pop(); upper.push(pt); }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

function minAreaRect(hull) {
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const c = Math.cos(-ang), s = Math.sin(-ang);
    let minx = 1e18, maxx = -1e18, miny = 1e18, maxy = -1e18;
    for (const p of hull) {
      const x = p[0] * c - p[1] * s, y = p[0] * s + p[1] * c;
      if (x < minx) minx = x; if (x > maxx) maxx = x;
      if (y < miny) miny = y; if (y > maxy) maxy = y;
    }
    const w = maxx - minx, hh = maxy - miny, area = w * hh;
    if (!best || area < best.area) best = { area, ang, cxr: (minx + maxx) / 2, cyr: (miny + maxy) / 2, w, h: hh };
  }
  const ca = Math.cos(best.ang), sa = Math.sin(best.ang);
  return {
    cx: best.cxr * ca - best.cyr * sa,
    cy: best.cxr * sa + best.cyr * ca,
    u: [ca, sa], v: [-sa, ca],
    hw: best.w / 2, hh: best.h / 2
  };
}

export function buildFootprint(rings, bcr, setback, cxg, cyg) {
  const mLat = 111320, mLng = 111320 * Math.cos(cyg * Math.PI / 180);
  const pts = [];
  for (const r of rings) for (const p of r) pts.push([(p[0] - cxg) * mLng, (p[1] - cyg) * mLat]);
  if (pts.length < 3) return null;
  const hull = convexHull(pts);
  if (hull.length < 3) return null;
  const rect = minAreaRect(hull);
  const b = Math.max(1, Math.min(100, Number(bcr) || 60));
  const s = Math.max(0, Number(setback) || 0);
  let hw = rect.hw - s, hh = rect.hh - s;
  if (hw <= 0.3 || hh <= 0.3) { hw = Math.max(0.5, rect.hw * 0.2); hh = Math.max(0.5, rect.hh * 0.2); }
  const siteA = rings.reduce((sum, r) => sum + ringAreaM2(r, cxg, cyg), 0);
  const allowed = siteA * b / 100;
  const area = 4 * hw * hh;
  if (area > allowed && area > 0) { const k = Math.sqrt(allowed / area); hw *= k; hh *= k; }
  const signs = [[1, 1], [-1, 1], [-1, -1], [1, -1]];
  const corners = [];
  for (const sg of signs) {
    const x = rect.cx + sg[0] * hw * rect.u[0] + sg[1] * hh * rect.v[0];
    const y = rect.cy + sg[0] * hw * rect.u[1] + sg[1] * hh * rect.v[1];
    corners.push([cxg + x / mLng, cyg + y / mLat]);
  }
  return corners;
}

function rdpOpen(points, eps) {
  if (points.length < 3) return points;
  let maxD = -1, idx = 0;
  const a = points[0], b = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const dx = b[0] - a[0], dy = b[1] - a[1]; const l2 = dx * dx + dy * dy;
    let t = l2 ? ((points[i][0] - a[0]) * dx + (points[i][1] - a[1]) * dy) / l2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const d = Math.hypot(points[i][0] - (a[0] + t * dx), points[i][1] - (a[1] + t * dy));
    if (d > maxD) { maxD = d; idx = i; }
  }
  if (maxD > eps) {
    const left = rdpOpen(points.slice(0, idx + 1), eps);
    const right = rdpOpen(points.slice(idx), eps);
    return left.slice(0, -1).concat(right);
  }
  return [a, b];
}
function simplifyClosed(points, eps) {
  const n = points.length;
  if (n < 4) return points;
  let far = 1, fd = -1;
  for (let i = 1; i < n; i++) { const dx = points[i][0] - points[0][0], dy = points[i][1] - points[0][1]; const d = dx * dx + dy * dy; if (d > fd) { fd = d; far = i; } }
  const c1 = rdpOpen(points.slice(0, far + 1), eps);
  const c2 = rdpOpen(points.slice(far).concat([points[0]]), eps);
  const out = c1.slice(0, -1).concat(c2.slice(0, -1));
  return out.length >= 3 ? out : points;
}
export function mergeOutline(rings) {
  const rs = (rings || []).filter(r => r && r.length >= 3);
  if (!rs.length) return null;
  const loops = unionLoops(rs, 6);
  let best = null, ba = -1;
  for (const lp of loops) {
    let arr = lp.slice();
    if (arr.length > 1 && Math.abs(arr[0][0] - arr[arr.length - 1][0]) < 1e-9 && Math.abs(arr[0][1] - arr[arr.length - 1][1]) < 1e-9) arr.pop();
    if (arr.length < 3) continue;
    let a = 0;
    for (let i = 0; i < arr.length; i++) { const p = arr[i], q = arr[(i + 1) % arr.length]; a += p[0] * q[1] - q[0] * p[1]; }
    a = Math.abs(a);
    if (a > ba) { ba = a; best = arr; }
  }
  if (!best) { const r = rs[0].slice(); if (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1]) r.pop(); return r.length >= 3 ? r : null; }
  if (best) {
    let cx = 0, cy = 0; for (const p of best) { cx += p[0]; cy += p[1]; } cx /= best.length; cy /= best.length;
    const mLat = 111320, mLng = 111320 * Math.cos(cy * Math.PI / 180);
    const pm = best.map(p => [(p[0] - cx) * mLng, (p[1] - cy) * mLat]);
    const sm = simplifyClosed(pm, 0.6);
    if (sm.length >= 3) best = sm.map(q => [cx + q[0] / mLng, cy + q[1] / mLat]);
  }
  return best;
}

export function offsetPerEdge(loop, setbacks, cxg, cyg) {
  const mLat = 111320, mLng = 111320 * Math.cos(cyg * Math.PI / 180);
  const pts = loop.map(p => ({ x: (p[0] - cxg) * mLng, y: (p[1] - cyg) * mLat }));
  const n = pts.length; if (n < 3) return null;
  let A = 0;
  for (let i = 0; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n]; A += a.x * b.y - b.x * a.y; }
  const ccw = A > 0;
  const L = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    let dx = b.x - a.x, dy = b.y - a.y; const len = Math.hypot(dx, dy) || 1; dx /= len; dy /= len;
    const nx = ccw ? -dy : dy, ny = ccw ? dx : -dx;
    const s = Math.max(0, Number(setbacks && setbacks[i]) || 0);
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
  if ((A2 > 0) !== ccw || Math.abs(A2) < 0.5) return null;
  return out.map(q => [cxg + q[0] / mLng, cyg + q[1] / mLat]);
}

export function buildFootprintFromEdges(rings, edgeSetbacks, uniformSetback, bcr, cxg, cyg) {
  const rs = (rings || []).filter(r => r && r.length >= 3);
  if (!rs.length) return { loop: null, foot: null };
  const loop = mergeOutline(rs);
  if (!loop) return { loop: null, foot: null };
  const n = loop.length;
  const sb = (Array.isArray(edgeSetbacks) && edgeSetbacks.length === n) ? edgeSetbacks : new Array(n).fill(Math.max(0, Number(uniformSetback) || 0));
  let foot = offsetPerEdge(loop, sb, cxg, cyg);
  if (!foot) foot = buildFootprint(rs, bcr, Math.max(0, Number(uniformSetback) || 0), cxg, cyg);
  if (foot) {
    const siteA = rs.reduce((s, r) => s + ringAreaM2(r, cxg, cyg), 0);
    const allowed = siteA * Math.max(1, Math.min(100, Number(bcr) || 60)) / 100;
    const fa = ringAreaM2(foot, cxg, cyg);
    if (fa > allowed && fa > 0) { const k = Math.sqrt(allowed / fa); foot = foot.map(q => [cxg + (q[0] - cxg) * k, cyg + (q[1] - cyg) * k]); }
  }
  return { loop, foot };
}

export async function mount(wrap, parcels, opts) {
  S.parcels = Array.isArray(parcels) ? parcels.filter(r => r && r.length >= 3) : [];
  S.opts = Object.assign({}, opts || {});
  await loadSDK();
  if (!S.overlay) buildOverlay(wrap);
  S.overlay.style.display = 'block';
  if (S.toneCtl) S.toneCtl.style.display = 'none'; if (S.tonePanel) S.tonePanel.style.display = 'flex';
  try { var mx = (S.wrap && S.wrap.querySelector) ? S.wrap.querySelector('.tj-map-max-btn') : null; if (mx) { mx.style.top = '44px'; mx.style.right = '8px'; } } catch (e) {}
  if (S.viewer) drawAll(true);
  return S.overlay;
}

export function update(parcels, opts) {
  if (Array.isArray(parcels)) S.parcels = parcels.filter(r => r && r.length >= 3);
  if (opts) S.opts = Object.assign({}, S.opts, opts);
  if (S.viewer) drawAll(false);
  if (S.hideSel) { clearTimeout(S._hidT); S._hidT = setTimeout(hideSelectedBuilding, 1400); }
}

export function unmount() { if (S.overlay) S.overlay.style.display = 'none'; if (S.toneCtl) S.toneCtl.style.display = 'none'; if (S.tonePanel) S.tonePanel.style.display = 'none'; try { var mx2 = (S.wrap && S.wrap.querySelector) ? S.wrap.querySelector('.tj-map-max-btn') : null; if (mx2) { mx2.style.top = ''; mx2.style.right = ''; } } catch (e) {} S.massFoot = null; try { if (S.massCanvas) { const c = S.massCanvas.getContext('2d'); c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, S.massCanvas.width, S.massCanvas.height); } } catch (e) {} }

export function setExisting(hide) {
  S.hideSel = hide !== false;
  clearTimeout(S._hidT);
  if (!S.hideSel) { restoreFeatures(); return; }
  S._hidT = setTimeout(hideSelectedBuilding, 1400);
}

function restoreFeatures() {
  for (const f of S.hiddenFeatures) { try { f.show = true; } catch (e) {} }
  S.hiddenFeatures = [];
  try { if (S.viewer) S.viewer.scene.requestRender(); } catch (e) {}
}

function pointInRing(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

function hideSelectedBuilding() {
  const v = S.viewer;
  if (!v || !S.hideSel) return;
  if (typeof Cesium === 'undefined') return;
  const C = Cesium;
  const scene = v.scene;
  restoreFeatures();
  const saved = [];
  for (const d of S.drawn) { try { if (typeof d.show !== 'undefined') { saved.push([d, d.show]); d.show = false; } } catch (e) {} }
  const found = [];
  const add = function (pk) {
    if (!pk) return;
    try {
      if ((C.Cesium3DTileFeature && pk instanceof C.Cesium3DTileFeature) || (C.Cesium3DTilePointFeature && pk instanceof C.Cesium3DTilePointFeature)) {
        if (found.indexOf(pk) < 0) found.push(pk);
      }
    } catch (e) {}
  };
  const cw = scene.canvas.clientWidth, ch = scene.canvas.clientHeight;
  for (const ring of S.parcels) {
    if (!ring || ring.length < 3) continue;
    let mnx = 1e9, mny = 1e9, mxx = -1e9, mxy = -1e9;
    for (const p of ring) { if (p[0] < mnx) mnx = p[0]; if (p[0] > mxx) mxx = p[0]; if (p[1] < mny) mny = p[1]; if (p[1] > mxy) mxy = p[1]; }
    const c = centroid(ring);
    let baseH = 0;
    try { const gh = scene.globe.getHeight(C.Cartographic.fromDegrees(c[0], c[1])); if (gh != null && isFinite(gh)) baseH = gh; } catch (e) {}
    for (let gx = 0; gx <= 2; gx++) {
      for (let gy = 0; gy <= 2; gy++) {
        const lng = mnx + (mxx - mnx) * (gx / 2), lat = mny + (mxy - mny) * (gy / 2);
        if (!pointInRing(ring, lng, lat)) continue;
        for (const alt of [2, 8, 16]) {
          try {
            const w = C.SceneTransforms.wgs84ToWindowCoordinates(scene, C.Cartesian3.fromDegrees(lng, lat, baseH + alt));
            if (!w || w.x < 0 || w.y < 0 || w.x > cw || w.y > ch) continue;
            const picks = scene.drillPick(new C.Cartesian2(w.x, w.y));
            if (picks) for (const pk of picks) add(pk);
          } catch (e) {}
        }
      }
    }
  }
  for (const pair of saved) { try { pair[0].show = pair[1]; } catch (e) {} }
  for (const f of found) { try { f.show = false; S.hiddenFeatures.push(f); } catch (e) {} }
  try { v.scene.requestRender(); } catch (e) {}
}

function hideLabels(v) {
  if (!v || typeof Cesium === 'undefined') return;
  const ch = { v: false };
  function walk(p) {
    if (!p) return;
    try {
      if (p instanceof Cesium.LabelCollection || p instanceof Cesium.BillboardCollection) { if (p.show) { p.show = false; ch.v = true; } return; }
      if (p instanceof Cesium.PrimitiveCollection) { const n = p.length; for (let i = 0; i < n; i++) walk(p.get(i)); }
    } catch (e) {}
  }
  try { const prims = v.scene.primitives; for (let i = 0; i < prims.length; i++) walk(prims.get(i)); } catch (e) {}
  if (ch.v) { try { v.scene.requestRender(); } catch (e) {} }
}

function drawMass2D() {
  const v = S.viewer, mc = S.massCanvas, wrap = S.massWrap;
  if (!v || !mc || !wrap || typeof Cesium === 'undefined') return;
  const w = wrap.clientWidth || 0, hgt = wrap.clientHeight || 0;
  if (!w || !hgt) return;
  const dpr = window.devicePixelRatio || 1;
  if (mc.width !== Math.round(w * dpr) || mc.height !== Math.round(hgt * dpr)) { mc.width = Math.round(w * dpr); mc.height = Math.round(hgt * dpr); }
  const ctx = mc.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, hgt);
  if (!S.overlay || S.overlay.style.display === 'none') return;
  const foot = S.massFoot, mh = S.massH;
  if (!foot || foot.length < 3 || !mh) return;
  const scene = v.scene;
  const proj = function (p, z) {
    try { return Cesium.SceneTransforms.wgs84ToWindowCoordinates(scene, Cesium.Cartesian3.fromDegrees(p[0], p[1], z)); } catch (e) { return null; }
  };
  const tops = [], bots = [];
  for (const p of foot) {
    const t = proj(p, mh.base + mh.h), b = proj(p, mh.base);
    if (!t || !b) return;
    tops.push(t); bots.push(b);
  }
  for (let i = 0; i < foot.length; i++) {
    const j = (i + 1) % foot.length;
    ctx.beginPath();
    ctx.moveTo(bots[i].x, bots[i].y); ctx.lineTo(bots[j].x, bots[j].y); ctx.lineTo(tops[j].x, tops[j].y); ctx.lineTo(tops[i].x, tops[i].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(37,99,235,0.72)';
    ctx.fill();
  }
  ctx.beginPath();
  ctx.moveTo(tops[0].x, tops[0].y);
  for (let i = 1; i < tops.length; i++) ctx.lineTo(tops[i].x, tops[i].y);
  ctx.closePath();
  ctx.fillStyle = 'rgba(59,130,246,0.95)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(30,58,138,0.95)';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.strokeStyle = 'rgba(30,58,138,0.6)';
  ctx.lineWidth = 1.5;
  for (let i = 0; i < foot.length; i++) { ctx.beginPath(); ctx.moveTo(bots[i].x, bots[i].y); ctx.lineTo(tops[i].x, tops[i].y); ctx.stroke(); }
}

function applyTone() {
  const ov = S.overlay; if (!ov) return;
  const L = Math.max(0, Math.min(1, S.tone == null ? 0.5 : S.tone));
  ov.style.filter = 'saturate(' + (1 - 0.5 * L).toFixed(3) + ') contrast(' + (1 - 0.18 * L).toFixed(3) + ') brightness(' + (1 + 0.06 * L).toFixed(3) + ')';
}

function buildOverlay(wrap) {
  const ov = document.createElement('div');
  ov.style.cssText = 'position:absolute;inset:0;z-index:20;background:#eef2f8;filter:saturate(0.5) contrast(0.82) brightness(1.06)';
  if (wrap && getComputedStyle(wrap).position === 'static') wrap.style.position = 'relative';
  const inner = document.createElement('div');
  inner.id = 'tj3d-inline';
  inner.style.cssText = 'position:absolute;inset:0';
  ov.appendChild(inner);
  const cov = document.createElement('div');
  cov.style.cssText = 'position:absolute;inset:0;z-index:10;background:#3b434d;display:flex;align-items:center;justify-content:center;color:#e5e7eb;font:600 13px "Pretendard","Noto Sans KR","Malgun Gothic",sans-serif';
  cov.textContent = '3D 불러오는 중...';
  ov.appendChild(cov);
  S.cover = cov;
  window.__tjSetTone = function (v) { S.tone = Math.max(0, Math.min(1, Number(v))); applyTone(); };
  try { if (typeof window.__tj3dTone === 'number') S.tone = window.__tj3dTone; } catch (e) {}
  var stt = document.getElementById('tj-tone-style'); if (!stt) { stt = document.createElement('style'); stt.id = 'tj-tone-style'; document.head.appendChild(stt); } stt.textContent = '.tj-tone-range{-webkit-appearance:none;appearance:none;width:56px;height:12px;background:transparent;outline:none;margin:0;vertical-align:middle}.tj-tone-range::-webkit-slider-runnable-track{height:5px;border-radius:3px;background:#4b5563}.tj-tone-range::-webkit-slider-thumb{-webkit-appearance:none;width:11px;height:11px;border-radius:50%;background:#2563eb;margin-top:-3px;border:none;cursor:pointer}.tj-tone-range::-moz-range-track{height:5px;border-radius:3px;background:#4b5563}.tj-tone-range::-moz-range-thumb{width:11px;height:11px;border:none;border-radius:50%;background:#2563eb;cursor:pointer}';
  var tp = document.createElement('div');
  tp.style.cssText = 'position:absolute;top:8px;right:8px;z-index:26;display:none;align-items:center;gap:4px;height:24px;box-sizing:border-box;background:var(--card,#fff);border:1px solid var(--line,#ddd);border-radius:8px;padding:0 5px;box-shadow:0 2px 8px rgba(0,0,0,.15);font:600 12px "Pretendard","Noto Sans KR","Malgun Gothic",sans-serif;color:var(--text,#222)';
  var lab = document.createElement('span'); lab.textContent = '톤';
  var tr = document.createElement('input'); tr.type = 'range'; tr.min = '1'; tr.max = '3'; tr.step = '1'; tr.className = 'tj-tone-range'; tr.style.width = '56px'; tr.style.minWidth = '0'; tr.style.flex = '0 0 56px'; tr.style.margin = '0';
  var tone0 = S.tone == null ? 0.5 : S.tone; var initIdx = tone0 >= 0.75 ? 3 : (tone0 >= 0.25 ? 2 : 1);
  tr.value = String(initIdx);
  tr.addEventListener('input', function () { S.tone = (Number(tr.value) - 1) / 2; applyTone(); });
  tp.appendChild(lab); tp.appendChild(tr);
  (wrap || document.body).appendChild(tp);
  S.tonePanel = tp;
  applyTone();
  (wrap || document.body).appendChild(ov);
  S.overlay = ov;
  S.wrap = (wrap || document.body);
  let iLon = 126.978, iLat = 37.5665, iAlt = 700;
  try {
    if (S.parcels && S.parcels.length) {
      let sx = 0, sy = 0, c = 0;
      for (const r of S.parcels) for (const p of r) { sx += p[0]; sy += p[1]; c++; }
      if (c) { iLon = sx / c; iLat = sy / c; iAlt = 350; }
    }
  } catch (e) {}
  const options = {
    mapId: 'tj3d-inline',
    initPosition: new window.vw.CameraPosition(new window.vw.CoordZ(iLon, iLat, iAlt), new window.vw.Direction(0, -55, 0)),
    logo: true, navigation: false
  };
  window.vw.ws3dInitCallBack = function () {
    try { S.viewer = window.ws3d.viewer; } catch (e) {}
    S.inited = true;
    S.jump = true;
    optimizeViewer(S.viewer);
    hideLabels(S.viewer);
    if (!window.__tjHideLabelsTimer) { window.__tjHideLabelsTimer = setInterval(function () { try { hideLabels(S.viewer); } catch (e) {} }, 3000); }
    try { S.viewer.scene.camera.moveEnd.addEventListener(function () { if (S.hideSel) { setTimeout(function () { try { hideSelectedBuilding(); } catch (e) {} }, 250); } }); } catch (e) {}
    setTimeout(function () { try { optimizeViewer(S.viewer); } catch (e) {} }, 1200);
    setTimeout(function () { try { optimizeViewer(S.viewer); } catch (e) {} }, 3500);
    drawAll(true);
    if (S.hideSel) { clearTimeout(S._hidT); S._hidT = setTimeout(hideSelectedBuilding, 1500); }
    setTimeout(function () { try { drawAll(false); } catch (e) {} }, 700);
    setTimeout(function () { try { if (S.cover) S.cover.style.display = 'none'; } catch (e) {} }, 300);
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
  const floors = Math.max(1, Number(S.opts.floors) || Math.floor(far / Math.max(bcr, 1)));
  const h = floors * FLOOR_H;
  let gx = 0, gy = 0, gc = 0;
  for (const ring of S.parcels) { for (const p of ring) { gx += p[0]; gy += p[1]; gc++; } }
  const cxg = gc ? gx / gc : 0, cyg = gc ? gy / gc : 0;
  let mbase = 0;
  try { const gh = v.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(cxg, cyg)); if (gh != null && isFinite(gh)) mbase = gh; } catch (e) {}
  mbase += 0.4;
  const massCol = '#2f6bff', edgeCol = '#1e3a8a';
  const setback = Math.max(0, Number(S.opts.setback) || 0);
  const ringsAll = S.parcels.filter(r => r && r.length >= 3);
  const bf = buildFootprintFromEdges(ringsAll, S.opts.edgeSetbacks, setback, bcr, cxg, cyg);
  const foot = bf.foot;
  if (foot) {
    S.drawn.push(v.entities.add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(foot)), height: mbase, extrudedHeight: mbase + h, material: Cesium.Color.fromCssColorString(massCol).withAlpha(0.72) } }));
    S.drawn.push(v.entities.add({ polyline: { positions: closedHeights(foot, mbase + h), width: 2, material: Cesium.Color.fromCssColorString(edgeCol) } }));
  }
  try { v.scene.requestRender(); } catch (e) {}
  if (fly !== false && S.parcels.length) {
    let mnx = 1e9, mny = 1e9, mxx = -1e9, mxy = -1e9;
    for (const ring of S.parcels) { for (const p of ring) { if (p[0] < mnx) mnx = p[0]; if (p[0] > mxx) mxx = p[0]; if (p[1] < mny) mny = p[1]; if (p[1] > mxy) mxy = p[1]; } }
    const clat = (mny + mxy) / 2, clon = (mnx + mxx) / 2;
    const spanM = Math.max((mxx - mnx) * 111000 * Math.cos(clat * Math.PI / 180), (mxy - mny) * 111000, 25);
    let baseH = 0; try { const gh = v.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(clon, clat)); if (gh != null && isFinite(gh)) baseH = gh; } catch (e) {}
    const pitchDeg = 30;
    const H = Math.max(70, spanM * 0.9);
    const D = H / Math.tan(pitchDeg * Math.PI / 180);
    const headDeg = 45;
    const hr = headDeg * Math.PI / 180;
    const dLat = (D * Math.cos(hr)) / 111000;
    const dLng = (D * Math.sin(hr)) / (111320 * Math.cos(clat * Math.PI / 180));
    const dest = Cesium.Cartesian3.fromDegrees(clon - dLng, clat - dLat, baseH + H);
    const orient = { heading: Cesium.Math.toRadians(headDeg), pitch: Cesium.Math.toRadians(-pitchDeg), roll: 0 };
    if (S.jump) { S.jump = false; try { v.camera.setView({ destination: dest, orientation: orient }); } catch (e) {} }
    else { try { v.camera.flyTo({ destination: dest, orientation: orient, duration: 1.2 }); } catch (e) {} }
  }
}
