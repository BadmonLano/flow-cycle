/* Flow Cycle - chart tools (FC-36, front end only).
 * A thin custom Chart.js plugin, no extra library:
 *   - drawing tools: trend line, horizontal level, zone (box), text note; undo; clear
 *   - drawings live in data units {v:1,type,x1,y1,x2,y2,yAxisID,text} in localStorage
 *     key "flowcycle.drawings.v1" and render as chartjs-plugin-annotation objects
 *     (keys "draw_<id>"), so they follow zoom/pan and survive refreshes and reloads
 *   - explicit mode: VIEW (pan + pinch on, canvas touch-action pan-y) or
 *     DRAW (pan off, pinch on, touch-action none). Tools are one-shot.
 *   - long-press a drawing in VIEW mode to select it and get a delete chip
 *   - one pointer handler with setPointerCapture (no touch listeners, so nothing
 *     double-fires alongside Hammer)
 *   - a small afterDraw crosshair (replaces chartjs-plugin-crosshair)
 *   - a tap card (FlowChartTools.showCard) used by the pins and zones
 *   - FlowChartTools.busy(): true in draw mode, mid-gesture, or <5s after a touch,
 *     so the 60s refresh can skip a tick instead of disturbing the user
 */
(function (root) {
  'use strict';
  var KEY = 'flowcycle.drawings.v1';
  var AX = 'yBtc';
  var LONG_MS = 550, MOVE_TOL = 8, QUIET_MS = 5000;
  var COLORS = { trend: '#4f9eff', hline: '#f5c518', zone: 'rgba(168,85,247,0.10)', note: '#e2e8f0' };

  var S = {
    chart: null, mode: 'view', tool: null, drawings: [], draft: null, selected: null,
    lastTouch: 0, pointers: {}, pressTimer: null, pressStart: null, cross: null, listeners: [],
    foreign: [], isTouch: false, raf: 0, note: null
  };
  var STALE_PTR_MS = 30000;   // a pointer "down" older than this is treated as lost (never blocks the refresh)

  function finiteDrawing(d) {
    return !!d && Number.isFinite(d.x1) && Number.isFinite(d.y1) && Number.isFinite(d.x2) && Number.isFinite(d.y2);
  }

  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      var arr = raw ? JSON.parse(raw) : [];
      arr = Array.isArray(arr) ? arr : [];
      S.drawings = []; S.foreign = [];
      arr.forEach(function (d) {
        if (!d || typeof d !== 'object') return;
        if (d.v === 1) { if (d.type && finiteDrawing(d)) S.drawings.push(d); }   // v1 with bad coordinates: dropped
        else S.foreign.push(d);   // another / newer version: kept untouched, never drawn, never deleted
      });
    } catch (e) { S.drawings = []; S.foreign = []; }
  }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(S.foreign.concat(S.drawings))); } catch (e) {} }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); }

  function scales() {
    var c = S.chart; return c ? { x: c.scales.x, y: c.scales[AX] } : null;
  }
  function toData(px, py) {
    var s = scales(); if (!s || !s.x || !s.y) return null;
    var x = s.x.getValueForPixel(px), y = s.y.getValueForPixel(py);
    if (!isFinite(x) || !isFinite(y)) return null;
    return { x: Math.round(x), y: y };
  }
  function toPx(x, y) {
    var s = scales(); if (!s || !s.x || !s.y) return null;
    return { x: s.x.getPixelForValue(x), y: s.y.getPixelForValue(y) };
  }
  function relPos(ev) {
    var r = S.chart.canvas.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  }
  function inArea(p) {
    var a = S.chart.chartArea; return a && p.x >= a.left && p.x <= a.right && p.y >= a.top && p.y <= a.bottom;
  }

  // ---- annotations ---------------------------------------------------------
  function annFor(d, isDraft) {
    var sel = S.selected === d.id;
    var bw = sel ? 3 : 2;
    var base = { yScaleID: d.yAxisID || AX, xScaleID: 'x', drawTime: 'afterDatasetsDraw', hitTolerance: 12 };
    var col = d.color || COLORS[d.type];
    var dash = isDraft ? [5, 4] : [];
    if (d.type === 'trend') return Object.assign(base, { type: 'line', xMin: d.x1, xMax: d.x2, yMin: d.y1, yMax: d.y2,
      borderColor: col, borderWidth: bw, borderDash: dash });
    if (d.type === 'hline') return Object.assign(base, { type: 'line', yMin: d.y1, yMax: d.y1,
      borderColor: col, borderWidth: bw, borderDash: isDraft ? dash : [6, 4],
      label: { display: true, content: fmtPrice(d.y1), position: 'end', backgroundColor: 'rgba(13,18,25,0.85)',
               color: col, font: { size: 10, family: 'Space Mono' }, padding: 3 } });
    if (d.type === 'zone') return Object.assign(base, { type: 'box', xMin: Math.min(d.x1, d.x2), xMax: Math.max(d.x1, d.x2),
      yMin: Math.min(d.y1, d.y2), yMax: Math.max(d.y1, d.y2), backgroundColor: COLORS.zone,
      borderColor: sel ? '#fff' : 'rgba(168,85,247,0.6)', borderWidth: sel ? 2 : 1, borderDash: dash });
    if (d.type === 'note') return Object.assign(base, { type: 'label', xValue: d.x1, yValue: d.y1,
      content: String(d.text || '').slice(0, 80) || 'note', color: col, backgroundColor: 'rgba(13,18,25,0.9)',
      borderColor: sel ? '#fff' : 'rgba(255,255,255,0.25)', borderWidth: 1, borderRadius: 4, padding: 5,
      font: { size: 11, family: 'Space Mono' } });
    return null;
  }
  function syncAnnotations() {
    var c = S.chart; if (!c || !c.options.plugins || !c.options.plugins.annotation) return;
    var ann = c.options.plugins.annotation.annotations;
    if (!ann || Array.isArray(ann)) return;
    Object.keys(ann).forEach(function (k) { if (k.indexOf('draw_') === 0) delete ann[k]; });
    S.drawings.forEach(function (d) { var a = annFor(d, false); if (a) ann['draw_' + d.id] = a; });
    delete ann['draw__draft'];   // the in-progress shape is painted in afterDraw (cheap), not as an annotation
  }
  // coalesce pointer-driven repaints to one per animation frame
  function scheduleDraw() {
    if (S.raf || !S.chart) return;
    var f = root.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    S.raf = f(function () { S.raf = 0; if (S.chart) S.chart.draw(); });
  }
  function redraw() { if (S.chart) { syncAnnotations(); S.chart.update('none'); } }

  function fmtPrice(v) {
    if (v == null || !isFinite(v)) return '';
    return v >= 1000 ? '$' + Math.round(v).toLocaleString('en-US') : '$' + Number(v).toFixed(2);
  }

  // ---- mode ----------------------------------------------------------------
  function setMode(mode, tool) {
    var c = S.chart; if (!c) return;
    hideNote();
    S.mode = mode; S.tool = mode === 'draw' ? tool : null; S.draft = null;
    var z = c.options.plugins.zoom;
    if (z && z.pan) z.pan.enabled = (mode !== 'draw');
    if (z && z.zoom && z.zoom.pinch) z.zoom.pinch.enabled = true;
    c.canvas.classList.toggle('fct-drawing', mode === 'draw');
    c.canvas.style.cursor = mode === 'draw' ? 'crosshair' : '';
    hideChip();
    redraw();
    updateToolbar();
  }
  function updateToolbar() {
    var bar = document.getElementById('fctToolbar'); if (!bar) return;
    bar.querySelectorAll('[data-tool]').forEach(function (b) {
      b.classList.toggle('on', S.mode === 'draw' && S.tool === b.getAttribute('data-tool'));
    });
    var v = bar.querySelector('[data-act="view"]'); if (v) v.classList.toggle('on', S.mode === 'view');
    var m = document.getElementById('fctModeLabel');
    if (m) m.textContent = S.mode === 'draw' ? ('DRAW · ' + ({ trend: 'tap-drag a trend line', hline: 'tap a price level',
      zone: 'drag a zone', note: 'tap where the note goes' })[S.tool]) : 'VIEW · drag to pan · pinch to zoom';
    var u = bar.querySelector('[data-act="undo"]'); if (u) u.disabled = !S.drawings.length;
    var cl = bar.querySelector('[data-act="clear"]'); if (cl) cl.disabled = !S.drawings.length;
  }

  // ---- delete chip / tap card -----------------------------------------------
  function wrap() { return S.chart && S.chart.canvas.parentNode; }
  function hideChip() { var el = document.getElementById('fctChip'); if (el) el.remove(); if (S.selected) { S.selected = null; } }
  function showChip(d, p) {
    hideChip(); S.selected = d.id; redraw();
    var w = wrap(); if (!w) return;
    var el = document.createElement('div'); el.id = 'fctChip'; el.className = 'fct-chip';
    el.style.left = Math.max(4, Math.min(p.x - 40, w.clientWidth - 120)) + 'px';
    el.style.top = Math.max(4, p.y - 52) + 'px';
    el.innerHTML = '<button type="button" data-a="del">✕ Delete</button><button type="button" data-a="x">Cancel</button>';
    el.addEventListener('click', function (e) {
      var a = e.target && e.target.getAttribute('data-a'); e.stopPropagation();
      if (a === 'del') { S.drawings = S.drawings.filter(function (x) { return x.id !== d.id; }); save(); }
      hideChip(); redraw(); updateToolbar();
    });
    w.appendChild(el);
  }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
  function hideCard() { var el = document.getElementById('fctCard'); if (el) el.remove(); }
  // card = {title, color, rows:[[k,v],...], text}; px/py = canvas pixels
  function showCard(card, px, py) {
    hideCard();
    var w = wrap(); if (!w || !card) return;
    var el = document.createElement('div'); el.id = 'fctCard'; el.className = 'fct-card';
    if (card.color) el.style.borderColor = card.color;
    var html = '<button type="button" class="fct-card-x" aria-label="Close">✕</button>';
    html += '<div class="fct-card-t" style="color:' + esc(card.color || '#e2e8f0') + '">' + esc(card.title || '') + '</div>';
    (card.rows || []).forEach(function (r) {
      if (r && r[1] != null && r[1] !== '') html += '<div class="fct-card-r"><span>' + esc(r[0]) + '</span><b>' + esc(r[1]) + '</b></div>';
    });
    if (card.text) html += '<div class="fct-card-p">' + esc(card.text) + '</div>';
    el.innerHTML = html;
    w.appendChild(el);
    var cw = el.offsetWidth || 240, ch = el.offsetHeight || 120;
    var left = px + 14, top = py - ch / 2;
    if (left + cw > w.clientWidth - 4) left = px - cw - 14;
    left = Math.max(4, Math.min(left, w.clientWidth - cw - 4));
    top = Math.max(4, Math.min(top, w.clientHeight - ch - 4));
    el.style.left = left + 'px'; el.style.top = top + 'px';
    el.querySelector('.fct-card-x').addEventListener('click', function (e) { e.stopPropagation(); hideCard(); });
    el.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    S.cardShownAt = Date.now();
  }

  // ---- inline note input (replaces window.prompt, which in-app browsers / PWAs can block) ----
  function cleanNote(t) { return String(t == null ? '' : t).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80); }
  function hideNote() { var el = document.getElementById('fctNote'); if (el) el.remove(); S.note = null; }
  function showNote(d, p) {
    hideNote(); hideChip();
    var w = wrap(); if (!w) return;
    S.note = d;
    var el = document.createElement('div'); el.id = 'fctNote'; el.className = 'fct-chip fct-note';
    el.style.left = Math.max(4, Math.min(p.x - 20, w.clientWidth - 250)) + 'px';
    el.style.top = Math.max(4, Math.min(p.y + 8, w.clientHeight - 48)) + 'px';
    var inp = document.createElement('input');
    inp.type = 'text'; inp.maxLength = 80; inp.placeholder = 'Note (80 chars)'; inp.setAttribute('aria-label', 'Note text');
    var ok = document.createElement('button'); ok.type = 'button'; ok.setAttribute('data-a', 'ok'); ok.textContent = '✓ Add';
    var no = document.createElement('button'); no.type = 'button'; no.setAttribute('data-a', 'x'); no.textContent = 'Cancel';
    el.appendChild(inp); el.appendChild(ok); el.appendChild(no);
    function commit() {
      var t = cleanNote(inp.value);
      if (!t) { setMode('view'); return; }
      d.text = t; d.id = uid(); S.note = null;
      S.drawings.push(d); save(); hideNote(); setMode('view');
    }
    ok.addEventListener('click', function (e) { e.stopPropagation(); commit(); });
    no.addEventListener('click', function (e) { e.stopPropagation(); setMode('view'); });
    inp.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); setMode('view'); }
    });
    el.addEventListener('pointerdown', function (e) { e.stopPropagation(); });
    w.appendChild(el);
    S.lastTouch = Date.now();
    try { inp.focus(); } catch (e) {}
  }

  // ---- hit test for long-press ----------------------------------------------
  function distSeg(p, a, b) {
    var dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy;
    var t = L ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L)) : 0;
    var x = a.x + t * dx, y = a.y + t * dy; return Math.hypot(p.x - x, p.y - y);
  }
  function hitDrawing(p) {
    var best = null, bestD = 18;
    S.drawings.forEach(function (d) {
      var a = toPx(d.x1, d.y1); if (!a) return;
      var dist = Infinity;
      if (d.type === 'trend') { var b = toPx(d.x2, d.y2); dist = distSeg(p, a, b); }
      else if (d.type === 'hline') dist = Math.abs(p.y - a.y);
      else if (d.type === 'note') dist = Math.hypot(p.x - a.x, p.y - a.y) - 20;
      else if (d.type === 'zone') {
        var b2 = toPx(d.x2, d.y2);
        var inside = p.x >= Math.min(a.x, b2.x) && p.x <= Math.max(a.x, b2.x) && p.y >= Math.min(a.y, b2.y) && p.y <= Math.max(a.y, b2.y);
        dist = inside ? 0 : Infinity;
      }
      if (dist < bestD) { bestD = dist; best = d; }
    });
    return best;
  }

  // ---- pointer handling ----------------------------------------------------
  function onDown(ev) {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;   // right / middle click: not a draw or a press
    if (S.note) return;   // finish or cancel the note first
    S.isTouch = ev.pointerType === 'touch';
    S.lastTouch = Date.now();
    S.pointers[ev.pointerId] = Date.now();
    try { S.chart.canvas.setPointerCapture(ev.pointerId); } catch (e) {}   // View mode too: the up always reaches us
    var npt = Object.keys(S.pointers).length;
    var p = relPos(ev);
    if (S.mode === 'draw') {
      if (npt > 1) { S.draft = null; scheduleDraw(); return; }   // second finger = pinch, not a drawing
      if (!inArea(p)) return;
      var dp = toData(p.x, p.y); if (!dp) return;
      S.draft = { v: 1, id: '_draft', type: S.tool, x1: dp.x, y1: dp.y, x2: dp.x, y2: dp.y, yAxisID: AX };
      if (ev.cancelable) ev.preventDefault();
      scheduleDraw();
      return;
    }
    // VIEW: arm long-press select (one finger only)
    clearTimeout(S.pressTimer);
    if (npt !== 1 || !inArea(p)) return;
    S.pressStart = p;
    S.pressTimer = setTimeout(function () {
      var d = hitDrawing(S.pressStart);
      if (d) showChip(d, S.pressStart);
    }, LONG_MS);
  }
  function onMove(ev) {
    var p = relPos(ev);
    S.isTouch = ev.pointerType === 'touch';
    S.cross = (!S.isTouch && inArea(p)) ? p : null;   // no crosshair on touch
    if (S.pressStart && Math.hypot(p.x - S.pressStart.x, p.y - S.pressStart.y) > MOVE_TOL) { clearTimeout(S.pressTimer); S.pressStart = null; }
    if (S.mode === 'draw' && S.draft && S.pointers[ev.pointerId]) {
      S.lastTouch = Date.now();
      var dp = toData(Math.max(S.chart.chartArea.left, Math.min(p.x, S.chart.chartArea.right)),
                      Math.max(S.chart.chartArea.top, Math.min(p.y, S.chart.chartArea.bottom)));
      if (dp && S.draft.type !== 'hline' && S.draft.type !== 'note') { S.draft.x2 = dp.x; S.draft.y2 = dp.y; }
      if (ev.cancelable) ev.preventDefault();
      scheduleDraw();   // only the draft is repainted, once per frame; committed annotations aren't rebuilt
    } else if (S.chart && !S.isTouch) {
      scheduleDraw();   // crosshair follows the mouse
    }
  }
  function onUp(ev) {
    delete S.pointers[ev.pointerId];
    clearTimeout(S.pressTimer); S.pressStart = null;
    S.lastTouch = Date.now();
    try { S.chart.canvas.releasePointerCapture(ev.pointerId); } catch (e) {}
    if (S.mode !== 'draw' || !S.draft) return;
    var d = S.draft; S.draft = null;
    var a = toPx(d.x1, d.y1), b = toPx(d.x2, d.y2);
    var size = (a && b) ? Math.hypot(b.x - a.x, b.y - a.y) : 0;
    if ((d.type === 'trend' || d.type === 'zone') && size < 6) { scheduleDraw(); return; } // a tap, not a shape
    if (d.type === 'note') { var np = toPx(d.x1, d.y1); showNote(d, np || relPos(ev)); return; }
    d.id = uid();
    S.drawings.push(d); save();
    setMode('view');   // one-shot tools
  }
  function onCancel(ev) { delete S.pointers[ev.pointerId]; clearTimeout(S.pressTimer); S.pressStart = null; if (S.draft) { S.draft = null; scheduleDraw(); } }
  function onLeave() { S.cross = null; scheduleDraw(); }
  // document-level cleanup: a release / cancel anywhere (even outside the canvas or window) can't leave a pointer stuck
  function onDocUp(ev) { if (S.pointers[ev.pointerId]) { delete S.pointers[ev.pointerId]; clearTimeout(S.pressTimer); S.pressStart = null; S.lastTouch = Date.now(); } }
  function onLost() { S.pointers = {}; clearTimeout(S.pressTimer); S.pressStart = null; S.cross = null; }
  function onDocDown(ev) {
    var card = document.getElementById('fctCard');
    if (card && !card.contains(ev.target) && Date.now() - (S.cardShownAt || 0) > 250) hideCard();
    var chip = document.getElementById('fctChip');
    if (chip && !chip.contains(ev.target) && ev.target !== (S.chart && S.chart.canvas)) { hideChip(); redraw(); }
  }

  function attach(chart) {
    var cv = chart.canvas;
    var add = function (t, el, ev, fn, opt) { el.addEventListener(ev, fn, opt); S.listeners.push([el, ev, fn, opt]); };
    add('c', cv, 'pointerdown', onDown, { passive: false });
    add('c', cv, 'pointermove', onMove, { passive: false });
    add('c', cv, 'pointerup', onUp);
    add('c', cv, 'pointercancel', onCancel);
    add('c', cv, 'pointerleave', onLeave);
    add('d', document, 'pointerdown', onDocDown, true);
    add('d', document, 'pointerup', onDocUp, true);
    add('d', document, 'pointercancel', onDocUp, true);
    add('d', cv, 'lostpointercapture', onDocUp);
    add('d', root, 'blur', onLost);
    cv.classList.add('fct-canvas');
  }

  // ---- toolbar wiring --------------------------------------------------------
  function bindToolbar() {
    var bar = document.getElementById('fctToolbar'); if (!bar || bar._fctBound) return;
    bar._fctBound = true;
    bar.addEventListener('click', function (e) {
      var b = e.target.closest('button'); if (!b) return;
      var tool = b.getAttribute('data-tool'), act = b.getAttribute('data-act');
      if (tool) { if (S.mode === 'draw' && S.tool === tool) setMode('view'); else setMode('draw', tool); }
      else if (act === 'view') setMode('view');
      else if (act === 'undo') { S.drawings.pop(); save(); hideChip(); redraw(); updateToolbar(); }
      else if (act === 'clear') {
        if (!S.drawings.length) return;
        if (!root.confirm || root.confirm('Clear all ' + S.drawings.length + ' drawing(s)?')) { S.drawings = []; save(); hideChip(); redraw(); updateToolbar(); }
      }
    });
    updateToolbar();
  }

  function drawDraft(ctx, a) {
    var d = S.draft, p1 = toPx(d.x1, d.y1), p2 = toPx(d.x2, d.y2); if (!p1 || !p2) return;
    ctx.save();
    ctx.beginPath(); ctx.rect(a.left, a.top, a.right - a.left, a.bottom - a.top); ctx.clip();
    ctx.setLineDash([5, 4]); ctx.lineWidth = 2;
    if (d.type === 'trend') {
      ctx.strokeStyle = COLORS.trend; ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
    } else if (d.type === 'hline') {
      ctx.strokeStyle = COLORS.hline; ctx.beginPath(); ctx.moveTo(a.left, p1.y); ctx.lineTo(a.right, p1.y); ctx.stroke();
    } else if (d.type === 'zone') {
      ctx.fillStyle = COLORS.zone; ctx.strokeStyle = 'rgba(168,85,247,0.6)'; ctx.lineWidth = 1;
      ctx.fillRect(Math.min(p1.x, p2.x), Math.min(p1.y, p2.y), Math.abs(p2.x - p1.x), Math.abs(p2.y - p1.y));
      ctx.strokeRect(Math.min(p1.x, p2.x), Math.min(p1.y, p2.y), Math.abs(p2.x - p1.x), Math.abs(p2.y - p1.y));
    }
    ctx.restore();
  }

  var plugin = {
    id: 'flowChartTools',
    afterInit: function (chart) {
      if (S.chart) return;  // one chart only (the main chart)
      S.chart = chart; load(); attach(chart); syncAnnotations();
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindToolbar); else bindToolbar();
    },
    beforeUpdate: function (chart) { if (chart === S.chart) syncAnnotations(); },
    afterDraw: function (chart) {
      if (chart !== S.chart) return;
      var ctx = chart.ctx, a = chart.chartArea;
      if (S.draft) drawDraft(ctx, a);
      if (S.isTouch) return;   // no crosshair on touch
      var act = chart.tooltip && chart.tooltip.getActiveElements ? chart.tooltip.getActiveElements() : [];
      var x = act && act.length ? act[0].element.x : (S.cross ? S.cross.x : null);
      if (x == null || x < a.left || x > a.right) return;
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.18)'; ctx.lineWidth = 1; ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(x, a.top); ctx.lineTo(x, a.bottom);
      if (S.cross) { ctx.moveTo(a.left, S.cross.y); ctx.lineTo(a.right, S.cross.y); }
      ctx.stroke(); ctx.setLineDash([]);
      var ys = chart.scales[AX];
      if (S.cross && ys && ys.options.display !== false) {
        var v = ys.getValueForPixel(S.cross.y), txt = fmtPrice(v);
        if (txt) {
          ctx.font = '10px "Space Mono", monospace';
          var w = ctx.measureText(txt).width + 8;
          ctx.fillStyle = 'rgba(247,147,26,0.9)'; ctx.fillRect(a.right - w, S.cross.y - 8, w, 16);
          ctx.fillStyle = '#000'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle'; ctx.fillText(txt, a.right - 4, S.cross.y);
        }
      }
      ctx.restore();
    }
  };

  root.FlowChartTools = {
    plugin: plugin,
    KEY: KEY,
    setMode: setMode,
    mode: function () { return S.mode; },
    busy: function () {
      var now = Date.now(), live = Object.keys(S.pointers).some(function (k) { return now - S.pointers[k] < STALE_PTR_MS; });
      return S.mode === 'draw' || !!S.draft || !!S.note || live || (now - S.lastTouch) < QUIET_MS;
    },
    drawings: function () { return S.drawings.slice(); },
    redraw: redraw,
    showCard: showCard,
    hideCard: hideCard,
    _state: S
  };
})(typeof window !== 'undefined' ? window : globalThis);
