import * as geo from './massing-inline.mjs';

const PENCIL = 'url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'24\' height=\'24\' viewBox=\'0 0 24 24\'%3E%3Cpath fill=\'%23111\' d=\'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z\'/%3E%3C/svg%3E") 2 22, pointer';

export function setupArchLine(opt) {
  const bar = opt.bar, wrap = opt.wrap;
  if (!bar || !wrap) return;
  if (bar.querySelector('.tj-line-btn')) return;
  if (!document.getElementById('tj-arch-style')) {
    const st = document.createElement('style'); st.id = 'tj-arch-style';
    st.textContent = '.tj-arch-editing,.tj-arch-editing *{cursor:default !important}.tj-arch-editing.tj-pencil,.tj-arch-editing.tj-pencil *{cursor:crosshair !important}';
    document.head.appendChild(st);
  }

  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'tj-line-btn'; btn.textContent = '건축선';
  bar.appendChild(btn);

  const panel = document.createElement('div');
  panel.className = 'tj-line-panel'; panel.style.display = 'none';
  panel.innerHTML = '<div class="tj-lp-title">건축선 (면별)</div>'
    + '<div class="tj-ctl-row"><label>전체 셋백 <b class="tj-lp-all">0m</b></label><input class="tj-lp-all-range" type="range" min="0" max="6" step="0.5" value="0"></div>'
    + '<div class="tj-ctl-row tj-lp-edge" style="display:none"><label><span class="tj-lp-edge-name">면</span> <b class="tj-lp-edge-v">0m</b></label><input class="tj-lp-edge-range" type="range" min="0" max="6" step="0.5" value="0"></div>'
    + '<div class="tj-hint2">건축면(파란 윤곽)의 변을 클릭 → 그 면 조정</div>';
  wrap.appendChild(panel);

  const allRange = panel.querySelector('.tj-lp-all-range');
  const allLabel = panel.querySelector('.tj-lp-all');
  const edgeRow = panel.querySelector('.tj-lp-edge');
  const edgeName = panel.querySelector('.tj-lp-edge-name');
  const edgeRange = panel.querySelector('.tj-lp-edge-range');
  const edgeLabel = panel.querySelector('.tj-lp-edge-v');

  let open = false, edges = null, sel = -1, curLoop = null, curSelGeom = null;
  let edgePolys = [], refPolys = [], prevPolys = [], bound = false, mapEl = null, mapKids = null, dataClickable = true;

  function N() { return opt.getNaver && opt.getNaver(); }
  function M() { return opt.getMap && opt.getMap(); }
  function getEl() {
    try {
      const Mp = M(); if (!Mp) return null;
      if (typeof Mp.getElement === 'function') return Mp.getElement();
      if (typeof Mp.getDiv === 'function') return Mp.getDiv();
      if (Mp.rendering && typeof Mp.rendering.getElement === 'function') return Mp.rendering.getElement();
    } catch (e) {}
    return null;
  }
  function clear(arr) { for (const p of arr) { try { p.setMap(null); } catch (e) {} } arr.length = 0; }
  function clearAll() { clear(edgePolys); clear(refPolys); clear(prevPolys); }

  function compute() {
    const rings = (opt.getRings && opt.getRings()) || [];
    if (!rings.length) return null;
    let gx = 0, gy = 0, gc = 0;
    for (const r of rings) for (const p of r) { gx += p[0]; gy += p[1]; gc++; }
    if (!gc) return null;
    const cxg = gx / gc, cyg = gy / gc;
    const bcr = opt.getBcr ? opt.getBcr() : 60;
    const uniform = opt.getUniform ? opt.getUniform() : 0;
    return { res: geo.buildFootprintFromEdges(rings, edges, uniform, bcr, cxg, cyg) };
  }

  function updatePanel() {
    allLabel.textContent = (Number(allRange.value) || 0) + 'm';
    if (sel >= 0 && edges && edges[sel] != null) {
      edgeRow.style.display = '';
      edgeName.textContent = (sel + 1) + '면';
      edgeRange.value = String(edges[sel] || 0);
      edgeLabel.textContent = (Number(edges[sel]) || 0) + 'm';
    } else {
      edgeRow.style.display = 'none';
    }
  }

  function styleEdges() {
    for (let i = 0; i < edgePolys.length; i++) {
      try { edgePolys[i].setOptions({ strokeColor: i === sel ? '#dc2626' : '#1d4ed8', strokeOpacity: i === sel ? 1 : 0.6, strokeWeight: i === sel ? 7 : 4 }); } catch (e) {}
    }
  }

  function draw() {
    const Ns = N(), Mp = M();
    if (!Ns || !Mp) return;
    const c = compute();
    if (!c || !c.res || !c.res.loop) { clearAll(); curLoop = null; curSelGeom = null; return; }
    curLoop = c.res.loop;
    if (!Array.isArray(edges) || edges.length !== curLoop.length) {
      edges = new Array(curLoop.length).fill(Number(allRange.value) || 0);
      if (sel >= edges.length) sel = -1;
    }
    const foot = c.res.foot;
    const selGeom = (foot && foot.length >= 3) ? foot : curLoop;
    curSelGeom = selGeom;

    clear(edgePolys); clear(refPolys);
    if (selGeom !== curLoop) {
      try {
        refPolys.push(new Ns.Polyline({ map: Mp, path: curLoop.concat([curLoop[0]]).map(function (q) { return new Ns.LatLng(q[1], q[0]); }), strokeColor: '#94a3b8', strokeOpacity: 0.5, strokeWeight: 2, zIndex: 1, clickable: false }));
      } catch (e) {}
    }
    for (let i = 0; i < selGeom.length; i++) {
      const a = selGeom[i], b = selGeom[(i + 1) % selGeom.length];
      try {
        edgePolys.push(new Ns.Polyline({ map: Mp, path: [new Ns.LatLng(a[1], a[0]), new Ns.LatLng(b[1], b[0])], strokeColor: '#1d4ed8', strokeOpacity: 0.6, strokeWeight: 4, zIndex: 3, clickable: false }));
      } catch (e) {}
    }
    styleEdges();
    clear(prevPolys);
    if (foot) {
      try {
        prevPolys.push(new Ns.Polygon({ map: Mp, paths: foot.map(function (q) { return new Ns.LatLng(q[1], q[0]); }), fillColor: '#2f6bff', fillOpacity: 0.18, strokeColor: '#2f6bff', strokeWeight: 1, zIndex: 2, clickable: false }));
      } catch (e) {}
    }
    updatePanel();
  }

  function segDist0(ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    let t = l2 ? (-(ax * dx + ay * dy)) / l2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    return Math.hypot(ax + t * dx, ay + t * dy);
  }

  function nearest(lat, lng) {
    const g = curSelGeom;
    if (!g || !g.length) return -1;
    const mLat = 111320, mLng = 111320 * Math.cos(lat * Math.PI / 180);
    let best = -1, bd = 1e9;
    for (let i = 0; i < g.length; i++) {
      const a = g[i], b = g[(i + 1) % g.length];
      const ax = (a[0] - lng) * mLng, ay = (a[1] - lat) * mLat;
      const bx = (b[0] - lng) * mLng, by = (b[1] - lat) * mLat;
      const d = segDist0(ax, ay, bx, by);
      if (d < bd) { bd = d; best = i; }
    }
    return bd <= 3.0 ? best : -1;
  }

  function applyCursor(state) {
    if (!mapEl) { mapEl = getEl(); }
    if (!mapEl) return;
    mapEl.classList.add('tj-arch-editing');
    if (state === 'pencil') mapEl.classList.add('tj-pencil'); else mapEl.classList.remove('tj-pencil');
    const val = state === 'pencil' ? 'crosshair' : 'default';
    try { mapEl.style.setProperty('cursor', val, 'important'); } catch (e) {}
    try { const kids = mapEl.querySelectorAll('*'); for (let i = 0; i < kids.length; i++) kids[i].style.setProperty('cursor', val, 'important'); } catch (e) {}
  }
  function restoreCursor() {
    if (!mapEl) return;
    mapEl.classList.remove('tj-arch-editing');
    mapEl.classList.remove('tj-pencil');
    try { mapEl.style.removeProperty('cursor'); } catch (e) {}
    try { const kids = mapEl.querySelectorAll('*'); for (let i = 0; i < kids.length; i++) kids[i].style.removeProperty('cursor'); } catch (e) {}
  }

  function bind() {
    if (bound) return;
    const Ns = N(), Mp = M();
    if (!Ns || !Mp) return;
    bound = true;
    mapEl = getEl();
    try { if (Mp.data && Mp.data.setClickable) { dataClickable = true; Mp.data.setClickable(false); } } catch (e) {}
    Ns.Event.addListener(Mp, 'click', function (e) {
      if (!open) return;
      const c = e && e.coord; if (!c) return;
      const idx = nearest(c.lat(), c.lng());
      if (idx >= 0) { sel = idx; styleEdges(); updatePanel(); }
    });
    Ns.Event.addListener(Mp, 'mousemove', function (e) {
      if (!open) return;
      const c = e && e.coord; if (!c) return;
      applyCursor(nearest(c.lat(), c.lng()) >= 0 ? 'pencil' : 'default');
    });
  }

  function emit() {
    if (!opt.onChange) return;
    try { opt.onChange({ uniform: Number(allRange.value) || 0, edgeSetbacks: edges ? edges.slice() : null }); } catch (e) {}
  }

  allRange.addEventListener('input', function () {
    const v = Number(allRange.value) || 0;
    if (edges) edges = edges.map(function () { return v; });
    allLabel.textContent = v + 'm';
    sel = -1;
    emit(); draw();
  });
  edgeRange.addEventListener('input', function () {
    if (sel < 0 || !edges) return;
    edges[sel] = Number(edgeRange.value) || 0;
    emit(); draw();
  });
  btn.addEventListener('click', function () {
    open = !open;
    window.__tjArchLineOpen = open;
    panel.style.display = open ? 'block' : 'none';
    btn.classList.toggle('active', open);
    if (open) {
      allRange.value = String(opt.getUniform ? opt.getUniform() : 0);
      sel = -1;
      bind();
      applyCursor('default');
      draw(); emit();
    } else {
      clearAll();
      restoreCursor();
      try { const Mp = M(); if (Mp && Mp.data && Mp.data.setClickable && dataClickable) Mp.data.setClickable(true); } catch (e) {}
    }
  });
}
