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
    const foot = scaleRing(ring, Math.sqrt(bcr / 100));
    const floors = Math.max(1, Number(S.opts.floors) || Math.floor(far / Math.max(bcr, 1)));
    const h = floors * FLOOR_H;
    const over = (S.opts.allowedFar != null) ? (bcr * floors > S.opts.allowedFar + 0.5) : !!S.opts.over;
    const massCol = over ? '#ff6b57' : '#2f6bff';
    const edgeCol = over ? '#b91c1c' : '#1e3a8a';
    const cc = centroid(ring);
    let baseH = 0;
    try { const gh = v.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(cc[0], cc[1])); if (gh != null && isFinite(gh)) baseH = gh; } catch (e) {}
    baseH += 0.4;
    S.drawn.push(v.entities.add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(foot)), height: baseH, extrudedHeight: baseH + h, material: Cesium.Color.fromCssColorString(massCol).withAlpha(0.72) } }));
    S.drawn.push(v.entities.add({ polyline: { positions: closedHeights(foot, baseH + h), width: 2, material: Cesium.Color.fromCssColorString(edgeCol) } }));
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
