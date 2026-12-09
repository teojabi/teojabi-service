import * as geo from './massing-inline.mjs';

export function setupArchLine(opt) {
  const bar = opt.bar, wrap = opt.wrap;
  if (!bar || !wrap) return;
  if (bar.querySelector('.tj-line-btn')) return;

  const btn = document.createElement('button');
  btn.type = 'button'; btn.className = 'tj-line-btn'; btn.textContent = '건축선';
  bar.appendChild(btn);

  const panel = document.createElement('div');
  panel.className = 'tj-line-panel'; panel.style.display = 'none';
  panel.innerHTML = '<div class="tj-lp-title">건축선 (면별)</div>'
    + '<div class="tj-ctl-row"><label>전체 셋백 <b class="tj-lp-all">0m</b></label><input class="tj-lp-all-range" type="range" min="0" max="6" step="0.5" value="0"></div>'
    + '<div class="tj-ctl-row tj-lp-edge" style="display:none"><label><span class="tj-lp-edge-name">면</span> <b class="tj-lp-edge-v">0m</b></label><input class="tj-lp-edge-range" type="range" min="0" max="6" step="0.5" value="0"></div>'
    + '<div class="tj-hint2">지도에서 면(변) 클릭 → 그 면만 조정</div>';
  wrap.appendChild(panel);

  const allRange = panel.querySelector('.tj-lp-all-range');
  const allLabel = panel.querySelector('.tj-lp-all');
  const edgeRow = panel.querySelector('.tj-lp-edge');
  const edgeName = panel.querySelector('.tj-lp-edge-name');
  const edgeRange = panel.querySelector('.tj-lp-edge-range');
  const edgeLabel = panel.querySelector('.tj-lp-edge-v');

  let open = false, edges = null, sel = -1, edgePolys = [], prevPolys = [];

  function N() { return opt.getNaver && opt.getNaver(); }
  function M() { return opt.getMap && opt.getMap(); }
  function clear(arr) { for (const p of arr) { try { p.setMap(null); } catch (e) {} } arr.length = 0; }
  function clearAll() { clear(edgePolys); clear(prevPolys); }

  function compute() {
    const rings = (opt.getRings && opt.getRings()) || [];
    if (!rings.length) return null;
    let gx = 0, gy = 0, gc = 0;
    for (const r of rings) for (const p of r) { gx += p[0]; gy += p[1]; gc++; }
    if (!gc) return null;
    const cxg = gx / gc, cyg = gy / gc;
    const bcr = opt.getBcr ? opt.getBcr() : 60;
    const uniform = opt.getUniform ? opt.getUniform() : 0;
    const res = geo.buildFootprintFromEdges(rings, edges, uniform, bcr, cxg, cyg);
    return { cxg: cxg, cyg: cyg, res: res };
  }

  function updatePanel() {
    const uniform = Number(allRange.value) || 0;
    allLabel.textContent = uniform + 'm';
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
      try { edgePolys[i].setOptions({ strokeColor: i === sel ? '#2563eb' : '#1d4ed8', strokeOpacity: i === sel ? 1 : 0.5, strokeWeight: i === sel ? 5 : 3 }); } catch (e) {}
    }
  }

  function draw() {
    const Ns = N(), Mp = M();
    if (!Ns || !Mp) return;
    const c = compute();
    if (!c || !c.res || !c.res.loop) { clearAll(); return; }
    const loop = c.res.loop;
    if (!Array.isArray(edges) || edges.length !== loop.length) {
      edges = new Array(loop.length).fill(Number(allRange.value) || 0);
      if (sel >= edges.length) sel = -1;
    }
    clear(edgePolys);
    for (let i = 0; i < loop.length; i++) {
      const a = loop[i], b = loop[(i + 1) % loop.length];
      (function (idx) {
        const pl = new Ns.Polyline({ map: Mp, path: [new Ns.LatLng(a[1], a[0]), new Ns.LatLng(b[1], b[0])], strokeColor: '#1d4ed8', strokeOpacity: 0.5, strokeWeight: 3, zIndex: 2 });
        Ns.Event.addListener(pl, 'click', function () { sel = idx; styleEdges(); updatePanel(); });
        edgePolys.push(pl);
      })(i);
    }
    styleEdges();
    clear(prevPolys);
    if (c.res.foot) {
      try {
        const poly = new Ns.Polygon({ map: Mp, paths: c.res.foot.map(function (q) { return new Ns.LatLng(q[1], q[0]); }), fillColor: '#2f6bff', fillOpacity: 0.28, strokeColor: '#1e3a8a', strokeWeight: 2, zIndex: 1, clickable: false });
        prevPolys.push(poly);
      } catch (e) {}
    }
    updatePanel();
  }

  function emit() {
    if (!opt.onChange) return;
    try { opt.onChange({ uniform: Number(allRange.value) || 0, edgeSetbacks: edges ? edges.slice() : null }); } catch (e) {}
  }

  allRange.addEventListener('input', function () {
    const v = Number(allRange.value) || 0;
    if (edges) edges = edges.map(function () { return v; });
    allLabel.textContent = v + 'm';
    emit(); draw();
  });
  edgeRange.addEventListener('input', function () {
    if (sel < 0 || !edges) return;
    edges[sel] = Number(edgeRange.value) || 0;
    emit(); draw();
  });
  btn.addEventListener('click', function () {
    open = !open;
    panel.style.display = open ? 'block' : 'none';
    btn.classList.toggle('active', open);
    if (open) {
      allRange.value = String(opt.getUniform ? opt.getUniform() : 0);
      sel = -1;
      draw(); emit();
    } else {
      clearAll();
    }
  });
}
