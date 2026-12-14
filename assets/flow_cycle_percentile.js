/* Flow Cycle - cycle-relative percentile (FC-36, front end only).
 * Reads two files the site already serves:
 *   data/cycle_turns.json   - real BTC turns since 2015 (type top|low, kind major|minor)
 *   data/chart_history.json - the daily all-time 0-100 Flow score (unchanged)
 * Cycle window (FC-51, 2026-12-14): a cycle is every run up and back down, low to low,
 * whether or not it makes an all-time high. Every confirmed low in cycle_turns.json
 * (type 'low', kind major OR minor) starts a window that runs up to (not including)
 * the next confirmed low. The current cycle runs from the latest confirmed low to today.
 * (Before FC-51 only MAJOR lows started a window, so one "cycle" spanned 2022-2026.)
 * FC-51b: a cycle is ACTIVE from its low until its top is confirmed (a top in cycle_turns.json
 * after the low). After that it is in its down leg and the window is "the last cycle" until
 * the next low confirms. The math is unchanged; only the label says which.
 * Percentile for day D = share of the window's chart_history scores dated from the
 * window start up to and including D whose score is <= D's score (as-of, no look-ahead).
 * Days missing from chart_history are simply not counted (n is the count of real rows).
 * A window with fewer than MIN_DAYS real rows up to D reports "early cycle, n=<days>".
 * Nothing here changes the score; it only ranks the score that is already stored.
 */
(function (root) {
  'use strict';
  var MIN_DAYS = 30;
  var DAY = 86400000;

  function dkey(s) { return (typeof s === 'string') ? s.slice(0, 10) : null; }
  function ms(s) { return new Date(s + 'T00:00:00').getTime(); }

  // name kept for compatibility; returns EVERY confirmed low (major and minor) since FC-51
  function majorLows(turns) {
    var list = (turns && Array.isArray(turns.turns)) ? turns.turns : (Array.isArray(turns) ? turns : []);
    return list.filter(function (t) { return t && t.type === 'low' && dkey(t.date); })
      .map(function (t) { return { date: dkey(t.date), price: t.price }; })
      .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
  }

  function ordinal(n) {
    var s = ['th', 'st', 'nd', 'rd'], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  // Build per-day percentiles for the whole history.
  function build(turns, history) {
    var lows = majorLows(turns);
    var rows = (Array.isArray(history) ? history : [])
      .filter(function (r) { return r && dkey(r.date) && typeof r.index === 'number' && isFinite(r.index); })
      .map(function (r) { return { date: dkey(r.date), score: r.index }; })
      .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    var tlist = (turns && Array.isArray(turns.turns)) ? turns.turns : (Array.isArray(turns) ? turns : []);
    var tops = tlist.filter(function (t) { return t && t.type === 'top' && dkey(t.date); })
      .map(function (t) { return { date: dkey(t.date), price: t.price }; })
      .sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    var out = { byDate: {}, windows: [], lows: lows, tops: tops, minDays: MIN_DAYS };
    if (!rows.length || !lows.length) return out;

    // window boundaries: each confirmed low starts a window; the next one ends it.
    var bounds = lows.map(function (l, i) {
      return { start: l.date, end: (i + 1 < lows.length) ? lows[i + 1].date : null, lowPrice: l.price };
    });
    var wi = -1, seen = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      // advance to the window this day belongs to
      var nwi = wi;
      while (nwi + 1 < bounds.length && r.date >= bounds[nwi + 1].start) nwi++;
      if (nwi < 0) { out.byDate[r.date] = { pct: null, n: 0, early: false, window: null }; continue; }
      if (nwi !== wi) {
        wi = nwi; seen = [];
        var b = bounds[wi];
        out.windows.push({ start: b.start, end: b.end, firstRow: r.date, rows: 0, missing: 0, lowPrice: b.lowPrice });
      }
      seen.push(r.score);
      var w = out.windows[out.windows.length - 1];
      w.rows = seen.length; w.lastRow = r.date;
      var n = seen.length, le = 0;
      for (var k = 0; k < n; k++) if (seen[k] <= r.score) le++;
      var calDays = Math.round((ms(r.date) - ms(w.firstRow)) / DAY) + 1;
      w.missing = calDays - n;
      out.byDate[r.date] = {
        pct: n >= MIN_DAYS ? Math.round(100 * le / n) : null,
        n: n, early: n < MIN_DAYS, window: w.start, missingInWindow: w.missing
      };
    }
    return out;
  }

  // Percentile of an arbitrary score (e.g. the live score) inside the current window.
  function current(model, history, score) {
    if (!model || !model.windows.length) return null;
    var w = model.windows[model.windows.length - 1];
    if (w.end) return null; // latest window closed means history ends before it - should not happen
    var vals = (history || []).filter(function (r) {
      var d = dkey(r && r.date); return d && d >= w.start && typeof r.index === 'number';
    }).map(function (r) { return r.index; });
    var n = vals.length;
    if (score == null || !isFinite(score)) return null;
    var le = vals.filter(function (v) { return v <= score; }).length;
    var topsAfter = (model.tops || []).filter(function (t) { return t.date > w.start; });
    var top = topsAfter.length ? topsAfter.reduce(function (a, b) { return (b.price > a.price) ? b : a; }) : null;
    return { pct: n >= MIN_DAYS ? Math.round(100 * le / n) : null, n: n, early: n < MIN_DAYS,
             window: w.start, missing: w.missing, downLeg: !!top, topDate: top ? top.date : null,
             topPrice: top ? top.price : null };
  }

  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function shortDate(s) { return (s && s.length >= 10) ? MON[parseInt(s.slice(5, 7), 10) - 1] + ' ' + parseInt(s.slice(8, 10), 10) : s; }
  function cyclePhrase(rec) {
    return rec && rec.downLeg ? 'percentile of the last cycle (since ' + shortDate(rec.window) + ' low)'
                              : 'percentile of this cycle';
  }

  function label(rec) {
    if (!rec) return '';
    if (rec.window == null) return 'before first confirmed low';
    if (rec.early) return 'early cycle, n=' + rec.n;
    return ordinal(rec.pct) + ' ' + cyclePhrase(rec);
  }

  root.FlowCyclePct = { build: build, current: current, label: label, ordinal: ordinal, cyclePhrase: cyclePhrase, shortDate: shortDate, MIN_DAYS: MIN_DAYS };
})(typeof window !== 'undefined' ? window : globalThis);
