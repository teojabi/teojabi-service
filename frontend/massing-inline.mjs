// massing-inline.mjs — 신축검토(site-view) 안에서 3D 지도를 '뷰 모드'로 띄우는 모듈 (P0)
//   VWorld SDK는 최초 mount 시 lazy 로드. 선택 필지 ring(들)을 받아 3D로 그림.
const SDK_URL = 'https://map.vworld.kr/js/webglMapInit.js.do?version=3.0&apiKey=5DC81489-6568-473C-BB3D-3D2C651F18DD&domain=https%3A%2F%2Fteojabi.com';
const FLOOR_H = 3.3;

let sdkPromise = null;
function loadSDK() {
  if (window.vw && window.ws3d) return Promise.resolve();
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise((resolve, reject) => {
    if (window.vw) { resolve(); return; }
    const s = document.createElement('script');
    s.type = 'text/javascript';
    s.src = SDK_URL;
    s.onload = () => {
      let n = 0;
      const t = setInterval(() => {
        n += 1;
        if (window.vw) { clearInterval(t); resolve(); }
        else if (n > 100) { clearInterval(t); reject(new Error('sdk not ready')); }
      }, 50);
    };
    s.onerror = () => reject(new Error('sdk load error'));
    document.head.appendChild(s);
  });
  sdkPromise.catch(() => { sdkPromise = null; });
  return sdkPromise;
}

const S = { inited: false, overlay: null, map: null, viewer: null, parcels: [], opts: {}, drawn: [] };

function centroid(ring) { let x = 0, y = 0; for (let i = 0; i < ring.length; i++) { x += ring[i][0]; y += ring[i][1]; } return [x / ring.length, y / ring.length]; }
function scaleRing(ring, f) { const c = centroid(ring); return ring.map(p => [c[0] + (p[0] - c[0]) * f, c[1] + (p[1] - c[1]) * f]); }
function flat(ring) { const a = []; for (let i = 0; i < ring.length; i++) a.push(ring[i][0], ring[i][1]); return a; }

export async function mount(wrap, parcels, opts) {
  S.parcels = Array.isArray(parcels) ? parcels.filter(r => r && r.length >= 3) : [];
  S.opts = opts || {};
  await loadSDK();
  if (!S.overlay) buildOverlay(wrap);
  S.overlay.style.display = 'block';
  if (S.viewer) drawAll();
  return S.overlay;
}

export function unmount() { if (S.overlay) S.overlay.style.display = 'none'; }

function buildOverlay(wrap) {
  const ov = document.createElement('div');
  ov.style.cssText = 'position:absolute;inset:0;z-index:60;background:#eef2f8';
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
    logo: true, navigation: true
  };
  window.vw.ws3dInitCallBack = function () {
    try { S.viewer = window.ws3d.viewer; } catch (e) {}
    S.inited = true;
    drawAll();
  };
  try {
    S.map = new window.vw.Map();
    S.map.setOption(options);
    S.map.start();
  } catch (e) { /* noop */ }
}

function drawAll() {
  const v = S.viewer;
  if (!v) return;
  for (const d of S.drawn) { try { v.entities.remove(d); } catch (e) {} }
  S.drawn = [];
  const far = Number(S.opts.far) || 250;
  const bcr = Math.max(10, Math.min(90, Number(S.opts.bcr) || 60));
  const hlim = Number(S.opts.height) || 0;
  let cx = 0, cy = 0, cn = 0;
  for (const ring of S.parcels) {
    if (!ring || ring.length < 3) continue;
    const f = flat(ring), closed = f.concat([ring[0][0], ring[0][1]]);
    S.drawn.push(v.entities.add({ polyline: { positions: Cesium.Cartesian3.fromDegreesArray(closed), width: 3.5, material: Cesium.Color.fromCssColorString('#1d4ed8'), clampToGround: true } }));
    S.drawn.push(v.entities.add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(f), material: Cesium.Color.fromCssColorString('#3b82f6').withAlpha(0.16), classificationType: Cesium.ClassificationType.TERRAIN } }));
    // 매스(각 필지에)
    const foot = scaleRing(ring, Math.sqrt(bcr / 100));
    let floors = Math.max(1, Math.floor(far / Math.max(bcr, 1)));
    if (hlim) floors = Math.min(floors, Math.floor(hlim / FLOOR_H));
    const h = floors * FLOOR_H;
    const cc = centroid(ring);
    let baseH = 0;
    try { const gh = v.scene.globe.getHeight(Cesium.Cartographic.fromDegrees(cc[0], cc[1])); if (gh != null && isFinite(gh)) baseH = gh; } catch (e) {}
    S.drawn.push(v.entities.add({ polygon: { hierarchy: Cesium.Cartesian3.fromDegreesArray(flat(foot)), height: baseH, extrudedHeight: baseH + h, material: Cesium.Color.fromCssColorString('#2f6bff').withAlpha(0.72) } }));
    S.drawn.push(v.entities.add({ polyline: { positions: closedHeights(foot, baseH + h), width: 2, material: Cesium.Color.fromCssColorString('#1e3a8a') } }));
    cx += cc[0]; cy += cc[1]; cn += 1;
  }
  if (cn) {
    try {
      v.camera.flyTo({ destination: Cesium.Cartesian3.fromDegrees(cx / cn, cy / cn, 420), orientation: { heading: 0, pitch: Cesium.Math.toRadians(-45), roll: 0 }, duration: 1.2 });
    } catch (e) {}
  }
}

function closedHeights(ring, h) {
  const a = [];
  for (let i = 0; i < ring.length; i++) a.push(ring[i][0], ring[i][1], h);
  a.push(ring[0][0], ring[0][1], h);
  return Cesium.Cartesian3.fromDegreesArrayHeights(a);
}
