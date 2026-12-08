import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.161.0/build/three.module.js';
import { apiFetch, apiUrl } from './api-client.mjs';

const $ = (s) => document.querySelector(s);
const fmt = (n, d = 1) => Number(n).toLocaleString('ko-KR', { maximumFractionDigits: d });

// ---------- geometry helpers (로컬 미터, x=동, z=북) ----------
const polyArea = (pts) => { let a = 0; for (let i = 0; i < pts.length; i++) { const [x1, z1] = pts[i], [x2, z2] = pts[(i + 1) % pts.length]; a += x1 * z2 - x2 * z1; } return Math.abs(a) / 2; };
const polyCentroid = (pts) => { let x = 0, z = 0; for (const p of pts) { x += p[0]; z += p[1]; } return [x / pts.length, z / pts.length]; };
const scaleAbout = (pts, c, f) => pts.map(([x, z]) => [c[0] + (x - c[0]) * f, c[1] + (z - c[1]) * f]);

// ---------- scene ----------
const state = { mode: 'demo', parcel: null, area: 0, buildings: [], roads: [], dongRings: [], dongName: '', bcr: 60, far: 250, hLimit: 0, floorH: 3.3 };

const DEMO_PARCEL = [[-10, -7], [6, -9], [17, -2], [15, 11], [2, 15], [-12, 9]];
const DEMO_BUILDINGS = [
  { ring: [[20, -10], [30, -10], [30, 2], [20, 2]], heightM: 18 },
  { ring: [[18, 6], [28, 6], [28, 16], [18, 16]], heightM: 24 },
  { ring: [[-26, -6], [-16, -6], [-16, 8], [-26, 8]], heightM: 12 },
];
const DEMO_ROADS = [
  { line: [[-60, 20], [60, 22]], widthM: 8 },
  { line: [[24, -60], [22, 60]], widthM: 6 },
];
const DEMO_DONG = [[[-42, -32], [42, -32], [44, 30], [-42, 30]]];

const container = $('#scene');
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xeef2f8);
const camera = new THREE.PerspectiveCamera(45, 1, 1, 30000);
const renderer = new THREE.WebGLRenderer({ antialias: true, logarithmicDepthBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
container.appendChild(renderer.domElement);

scene.add(new THREE.HemisphereLight(0xffffff, 0x8a94a6, 0.95));
const sun = new THREE.DirectionalLight(0xffffff, 1.05); sun.position.set(80, 160, 60); scene.add(sun);
const fill = new THREE.DirectionalLight(0xffffff, 0.3); fill.position.set(-90, 70, -60); scene.add(fill);

const ground = new THREE.Mesh(new THREE.PlaneGeometry(8000, 8000), new THREE.MeshBasicMaterial({ color: 0xe6ebf3 }));
ground.rotation.x = -Math.PI / 2; ground.position.y = -0.6; scene.add(ground);

const basemapGroup = new THREE.Group();
const dongGroup = new THREE.Group();
const roadsGroup = new THREE.Group();
const parcelGroup = new THREE.Group();
const buildingsGroup = new THREE.Group();
const massGroup = new THREE.Group();
scene.add(basemapGroup, dongGroup, roadsGroup, parcelGroup, buildingsGroup, massGroup);

const matParcel = new THREE.MeshStandardMaterial({ color: 0xbfd3ef, roughness: 1, transparent: true, opacity: 0.5 });
const matBuilding = new THREE.MeshStandardMaterial({ color: 0x9aa7b8, roughness: 0.95, flatShading: true });
const matMass = new THREE.MeshStandardMaterial({ color: 0x2563eb, roughness: 0.75, transparent: true, opacity: 0.85 });

// ---------- orbit ----------
const orbit = { radius: 220, theta: 0.7, phi: 0.95, target: new THREE.Vector3(0, 6, 0) };
function applyCamera() {
  camera.position.set(
    orbit.target.x + orbit.radius * Math.sin(orbit.phi) * Math.sin(orbit.theta),
    orbit.target.y + orbit.radius * Math.cos(orbit.phi),
    orbit.target.z + orbit.radius * Math.sin(orbit.phi) * Math.cos(orbit.theta),
  );
  camera.lookAt(orbit.target);
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function forwardGround() { const v = new THREE.Vector3(); camera.getWorldDirection(v); v.y = 0; if (v.lengthSq() < 1e-6) v.set(0, 0, -1); return v.normalize(); }
function rightGround() { const r = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0); r.y = 0; if (r.lengthSq() < 1e-6) r.set(1, 0, 0); return r.normalize(); }
function panPixels(dx, dy) { const s = orbit.radius * 0.0016; orbit.target.addScaledVector(rightGround(), -dx * s); orbit.target.addScaledVector(forwardGround(), dy * s); }

const el = renderer.domElement;
el.style.touchAction = 'none';
const pointers = new Map();
let gPrevDist = 0, gPrevCx = 0, gPrevCy = 0;
function twoPointerUpdate() {
  const ps = [...pointers.values()];
  if (ps.length < 2) return;
  const [a, b] = ps;
  const dist = Math.hypot(a.x - b.x, a.y - b.y);
  const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
  if (gPrevDist > 0 && dist > 0) { orbit.radius = clamp(orbit.radius * (gPrevDist / dist), 8, 4000); panPixels(cx - gPrevCx, cy - gPrevCy); }
  gPrevDist = dist; gPrevCx = cx; gPrevCy = cy;
}
el.addEventListener('contextmenu', (e) => e.preventDefault());
el.addEventListener('pointerdown', (e) => { try { el.setPointerCapture(e.pointerId); } catch (_e) {} pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, button: e.button }); if (pointers.size === 2) gPrevDist = 0; });
el.addEventListener('pointermove', (e) => {
  const p = pointers.get(e.pointerId); if (!p) return;
  const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY;
  if (pointers.size >= 2) { twoPointerUpdate(); return; }
  const panning = e.buttons === 2 || e.buttons === 4 || e.button === 1 || e.shiftKey;
  if (panning) panPixels(dx, dy);
  else { orbit.theta -= dx * 0.008; orbit.phi = clamp(orbit.phi - dy * 0.006, 0.12, 1.5); }
});
function endPointer(e) { pointers.delete(e.pointerId); try { el.releasePointerCapture(e.pointerId); } catch (_e) {} if (pointers.size < 2) gPrevDist = 0; }
el.addEventListener('pointerup', endPointer);
el.addEventListener('pointercancel', endPointer);
el.addEventListener('wheel', (e) => { e.preventDefault(); orbit.radius = clamp(orbit.radius * Math.exp(e.deltaY * 0.0011), 8, 4000); }, { passive: false });

window.addEventListener('keydown', (e) => {
  const t = e.target; if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')) return;
  const step = orbit.radius * 0.07;
  if (e.key === 'ArrowLeft') { orbit.target.addScaledVector(rightGround(), -step); e.preventDefault(); }
  else if (e.key === 'ArrowRight') { orbit.target.addScaledVector(rightGround(), step); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { orbit.target.addScaledVector(forwardGround(), step); e.preventDefault(); }
  else if (e.key === 'ArrowDown') { orbit.target.addScaledVector(forwardGround(), -step); e.preventDefault(); }
  else if (e.key === '+' || e.key === '=') { orbit.radius = clamp(orbit.radius * 0.9, 8, 4000); }
  else if (e.key === '-' || e.key === '_') { orbit.radius = clamp(orbit.radius * 1.1, 8, 4000); }
});

// ---------- mesh builders ----------
function ringToShape(ring) {
  const shape = new THREE.Shape();
  ring.forEach(([x, z], i) => (i === 0 ? shape.moveTo(x, z) : shape.lineTo(x, z)));
  shape.closePath();
  return shape;
}
function extrude(ring, height, mat) {
  const geo = new THREE.ExtrudeGeometry(ringToShape(ring), { depth: Math.max(height, 0.05), bevelEnabled: false });
  geo.rotateX(-Math.PI / 2);
  return new THREE.Mesh(geo, mat);
}
function ringLine(ring, color, y, opacity = 1) {
  const pts = ring.map(([x, z]) => new THREE.Vector3(x, y, -z));
  pts.push(pts[0]);
  return new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color, transparent: opacity < 1, opacity }));
}
function clearGroup(g) { while (g.children.length) { const c = g.children.pop(); if (c.geometry) c.geometry.dispose(); } }

function buildDong() {
  clearGroup(dongGroup);
  for (const ring of state.dongRings) {
    if (!ring || ring.length < 3) continue;
    dongGroup.add(ringLine(ring, 0x7c3aed, 0.3, 0.55));
  }
}

function buildRoads() {
  clearGroup(roadsGroup);
  if (!state.roads.length) return;
  const pos = [];
  let ri = 0;
  for (const r of state.roads) {
    const line = r.line;
    ri += 1;
    if (!line || line.length < 2) continue;
    const y = 0.2 + (ri % 20) * 0.004; // 도로마다 미세 높이차 → 겹침 z-fighting 완화
    const half = clamp((r.widthM || 7) / 2, 2.5, 30);
    for (let i = 0; i < line.length - 1; i++) {
      const [x1, z1] = line[i], [x2, z2] = line[i + 1];
      const dx = x2 - x1, dz = z2 - z1, len = Math.hypot(dx, dz);
      if (len < 0.2) continue;
      const nx = -dz / len * half, nz = dx / len * half;
      const a = [x1 + nx, y, -(z1 + nz)], b = [x1 - nx, y, -(z1 - nz)], c = [x2 + nx, y, -(z2 + nz)], d = [x2 - nx, y, -(z2 - nz)];
      pos.push(...a, ...b, ...c, ...c, ...b, ...d);
    }
  }
  if (!pos.length) return;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  roadsGroup.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0x5b6472, transparent: true, opacity: 0.9, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 })));
}

function buildParcel() {
  clearGroup(parcelGroup);
  if (!state.parcel) return;
  parcelGroup.add(extrude(state.parcel, 0.15, matParcel));
  parcelGroup.add(ringLine(state.parcel, 0x1e3a8a, 0.4));
}

function buildBuildings() {
  clearGroup(buildingsGroup);
  for (const b of state.buildings) {
    if (!b.ring || b.ring.length < 3 || !(b.heightM > 0)) continue;
    buildingsGroup.add(extrude(b.ring, b.heightM, matBuilding));
    buildingsGroup.add(ringLine(b.ring, 0x64748b, b.heightM + 0.05, 0.5));
  }
}

// ---------- massing calc ----------
function computeMassing() {
  const area = state.area || 1;
  const footTarget = area * state.bcr / 100;
  const floorTarget = area * state.far / 100;
  const f = Math.min(1, Math.sqrt(footTarget / area));
  const footprint = scaleAbout(state.parcel, [0, 0], f);
  const footArea = Math.max(footTarget, 1);
  let floors = Math.max(1, Math.floor(floorTarget / Math.max(footArea, 1e-6)));
  if (state.hLimit > 0) floors = Math.min(floors, Math.max(1, Math.floor(state.hLimit / state.floorH)));
  const massHeight = state.hLimit > 0 ? Math.min(floors * state.floorH, state.hLimit) : floors * state.floorH;
  const totalArea = footArea * floors;
  return { footprint, footArea, floors, massHeight, totalArea, bcrActual: footArea / area * 100, farActual: totalArea / area * 100 };
}

function buildMassing() {
  clearGroup(massGroup);
  if (!state.parcel) return null;
  const m = computeMassing();
  if (m.floors > 0) {
    massGroup.add(extrude(m.footprint, m.massHeight, matMass));
    const step = Math.max(1, Math.ceil(m.floors / 25));
    for (let i = 1; i <= m.floors; i += step) massGroup.add(ringLine(m.footprint, 0x1e40af, i * state.floorH, 0.35));
    massGroup.add(ringLine(m.footprint, 0x0f172a, m.massHeight + 0.05));
    if (state.hLimit > 0) massGroup.add(ringLine(state.parcel, 0xb91c1c, state.hLimit, 0.5));
  }
  updateGauges(m);
  return m;
}

function updateGauges(m) {
  $('#g-area').textContent = fmt(state.area);
  $('#g-bcr').textContent = fmt(m.bcrActual);
  $('#g-foot').textContent = fmt(m.footArea);
  $('#g-far').textContent = fmt(m.farActual);
  $('#g-floor').textContent = fmt(m.totalArea);
  $('#g-floors').textContent = m.floors;
  $('#g-height').textContent = fmt(m.massHeight);
}

// ---------- fit ----------
function fitView() {
  let minx = Infinity, maxx = -Infinity, minz = Infinity, maxz = -Infinity, maxy = 10;
  const acc = (ring, h) => { for (const [x, z] of ring) { minx = Math.min(minx, x); maxx = Math.max(maxx, x); minz = Math.min(minz, z); maxz = Math.max(maxz, z); } maxy = Math.max(maxy, h || 0); };
  if (state.parcel) acc(state.parcel, computeMassing().massHeight);
  for (const b of state.buildings) if (b.ring) acc(b.ring, b.heightM);
  for (const r of state.roads) for (const p of r.line) { minx = Math.min(minx, p[0]); maxx = Math.max(maxx, p[0]); minz = Math.min(minz, p[1]); maxz = Math.max(maxz, p[1]); }
  if (!isFinite(minx)) { orbit.target.set(0, 6, 0); orbit.radius = 220; return; }
  const cx = (minx + maxx) / 2, cz = (minz + maxz) / 2;
  const span = Math.max(maxx - minx, maxz - minz, maxy * 1.2, 40);
  orbit.target.set(cx, Math.min(maxy * 0.4, span * 0.3), cz);
  orbit.radius = span * 1.9;
}

function rebuild() { buildDong(); buildRoads(); buildParcel(); buildBuildings(); buildMassing(); }

// ---------- data ----------
function makeProjector(origin) {
  const mLat = 110540, mLng = 111320 * Math.cos(origin.lat * Math.PI / 180);
  return ([lon, lat]) => [(lon - origin.lng) * mLng, (lat - origin.lat) * mLat];
}
function centroidLonLat(ring) { let lon = 0, lat = 0; for (const [a, b] of ring) { lon += a; lat += b; } return { lng: lon / ring.length, lat: lat / ring.length }; }

function applyScene(s) {
  const origin = centroidLonLat(s.parcel);
  const proj = makeProjector(origin);
  let parcel = s.parcel.map(proj);
  const [ox, oz] = polyCentroid(parcel);
  const local = (ring) => ring.map(proj).map(([x, z]) => [x - ox, z - oz]);
  parcel = parcel.map(([x, z]) => [x - ox, z - oz]);
  state.mode = 'real';
  state.parcel = parcel;
  state.area = polyArea(parcel);
  state.buildings = (s.buildings || []).map((b) => ({ ring: local(b.ring), heightM: b.heightM, name: b.name }));
  state.roads = (s.roads || []).filter((r) => r.line && r.line.length >= 2).map((r) => ({ line: local(r.line), widthM: r.widthM }));
  state.dongRings = ((s.dong && s.dong.rings) || []).map((ring) => local(ring));
  state.dongName = (s.dong && s.dong.name) || '';
  let rect = null;
  if (s.bbox) {
    const sw = proj([s.bbox.minLon, s.bbox.minLat]);
    const ne = proj([s.bbox.maxLon, s.bbox.maxLat]);
    rect = { minx: sw[0] - ox, maxx: ne[0] - ox, minz: sw[1] - oz, maxz: ne[1] - oz };
  }
  rebuild();
  loadBasemap(s.bbox, rect);
  fitView();
}

let basemapSeq = 0;
function loadBasemap(bbox, rect) {
  clearGroup(basemapGroup);
  if (!bbox || !rect) return;
  const seq = ++basemapSeq;
  const q = `${bbox.minLon},${bbox.minLat},${bbox.maxLon},${bbox.maxLat}`;
  const path = '/api/basemap?bbox=' + encodeURIComponent(q);
  const url = IS_LOCAL ? path : apiUrl(path);
  const loader = new THREE.TextureLoader();
  loader.setCrossOrigin('anonymous');
  loader.load(url, (tex) => {
    if (seq !== basemapSeq) return;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.minFilter = THREE.LinearFilter;
    const { minx, maxx, minz, maxz } = rect;
    const y = -0.1;
    const NW = [minx, y, -maxz], NE = [maxx, y, -maxz], SW = [minx, y, -minz], SE = [maxx, y, -minz];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([...NW, ...SW, ...SE, ...NW, ...SE, ...NE], 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 1, 0, 1, 1], 2));
    basemapGroup.add(new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide })));
  }, undefined, () => {});
}

function setStatus(text, err = false) { const el = $('#status'); el.textContent = text; el.classList.toggle('err', !!err); }

const IS_LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);
async function fetchScene(q) {
  const qs = 'q=' + encodeURIComponent(q);
  if (IS_LOCAL) { const r = await fetch('/api/scene?' + qs, { cache: 'no-store' }); return await r.json(); }
  const r = await apiFetch('/api/scene?' + qs);
  return await r.json();
}
async function loadScene(q) {
  if (!q) return;
  setStatus('불러오는 중… · ' + q);
  try {
    const s = await fetchScene(q);
    if (s.status !== 'ready') { setStatus(s.message || '불러오지 못했습니다.', true); return; }
    applyScene(s);
    const est = s.buildings.some((b) => b.heightEstimated) ? ' · 일부 높이 추정' : '';
    const dong = s.dong && s.dong.name ? ` · ${s.dong.name}` : '';
    setStatus(`${s.address || ''}${dong} · 필지 ${s.pnu || ''} · 건물 ${s.buildings.length}동 · 도로 ${(s.roads || []).length}${est}`);
  } catch (e) {
    setStatus('불러오기 실패: ' + (e && e.message ? e.message : '알 수 없는 오류'), true);
  }
}

function loadDemo() {
  state.mode = 'demo';
  state.parcel = DEMO_PARCEL;
  state.area = polyArea(DEMO_PARCEL);
  state.buildings = DEMO_BUILDINGS;
  state.roads = DEMO_ROADS;
  state.dongRings = DEMO_DONG.map((r) => r);
  state.dongName = '';
  rebuild();
  fitView();
  setStatus('데모입니다. 위에 주소를 넣으면 실제 필지·주변건물·도로를 동 단위로 불러옵니다.');
}

// ---------- UI ----------
function bindSlider(id, key, fmtFn) {
  const s = $('#' + id);
  const label = $('#' + id.replace('s-', 'v-'));
  s.addEventListener('input', () => { state[key] = Number(s.value); label.textContent = fmtFn(state[key]); buildMassing(); });
  label.textContent = fmtFn(state[key]);
}
bindSlider('s-bcr', 'bcr', (v) => v + '%');
bindSlider('s-far', 'far', (v) => v + '%');
bindSlider('s-h', 'hLimit', (v) => (v > 0 ? v + 'm' : '제한 없음'));
bindSlider('s-fh', 'floorH', (v) => v.toFixed(1) + 'm');

$('#q-btn').addEventListener('click', () => loadScene($('#q').value.trim()));
$('#q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); loadScene($('#q').value.trim()); } });

// ---------- loop ----------
function resize() { const w = container.clientWidth, h = container.clientHeight; if (!w || !h) return; renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix(); }
window.addEventListener('resize', resize);
function tick() { requestAnimationFrame(tick); applyCamera(); renderer.render(scene, camera); }

resize();
setStatus('주소를 검색하면 그 주변 건물·도로가 동 단위로 표시됩니다.');
const initialQ = new URLSearchParams(location.search).get('q');
if (initialQ) { $('#q').value = initialQ; loadScene(initialQ); }
tick();
