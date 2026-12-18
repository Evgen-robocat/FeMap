/**
 * Файл    : frontend/static/geosat.js
 * Версия  : 1.1.1 (7.2.22)
 * Назначение: слой «📡 Геостационарные спутники» и «🛰 Рассвет» на карте.
 *
 * Данные ГСО:
 *   1) /data/geo-sats.json — делается скриптом tools/fetch_geo.py (быстро, без внешних запросов);
 *   2) если файла нет — прямой запрос к CelesTrak (GROUP=geo) и классификация здесь же
 *      по правилам /data/geo-groups.json.
 * Данные «Рассвета»: всегда CelesTrak (NAME=RASSVET), т.к. орбиты меняются быстро.
 *
 * Положения: SGP4 (satellite.js) на момент state.astro.date.
 * Рисование: оверлей #layer-geo (не масштабируется вместе с картой), слой с pointer-events:none —
 * поэтому клики ловятся общим обработчиком по ближайшей точке (не ломает щипок зума).
 *
 * Публичное: geoInit(), renderGeo()
 */

var GEO_CELESTRAK_GEO = 'https://celestrak.org/NORAD/elements/gp.php?GROUP=geo&FORMAT=json';
var GEO_CELESTRAK_RAS = 'https://celestrak.org/NORAD/elements/gp.php?NAME=RASSVET&FORMAT=json';
var GEO_SIDEREAL_MM   = 1.00273791;

var GEO = {
  on: false,                       // чекбокс «Геостационарные»
  eights: true,                    // v7.2.21: суточные восьмёрки наклонных спутников при приближении
  st: { work: true, incl: true, dead: false },   // какие состояния показывать
  grp: {},                         // id группы -> показывать
  groups: [],                      // [{id,ru,en,de}]
  rules: null,                     // скомпилированные правила (для живой загрузки)
  sats: [],                        // [{n,id,int,g,st,ep,mm,e,i,o,w,m,bs,md,rec}]
  loaded: false, loading: false, error: '', source: '', generated: '',
  uiLang: null, hit: [], card: null,
  ras: { on: false, sats: [], loaded: false, loading: false, error: '' },
};

var GEO_COL = { work: '#ffd24a', incl: '#ff9f43', dead: '#8b97a8', ras: '#4dd0ff' };

var GEO_T = {
  ru: {
    eights: 'восьмёрки наклонных (при приближении)',
    stW: 'работают', stI: 'наклонная орбита', stD: 'не управляются',
    all: 'все группы', none: 'снять все', loading: 'Загружаю данные…', err: 'Не удалось загрузить данные: ',
    shown: 'на карте', of: 'из', age: 'Элементы орбит', src: 'источник',
    nodata: 'нет данных', rasNone: 'CelesTrak не вернул спутников «Рассвет»',
    card: { norad: 'NORAD', intl: 'Междунар. обозначение', group: 'Группа', state: 'Состояние',
            lon: 'Долгота', lat: 'Широта', inc: 'Наклонение', alt: 'Высота', drift: 'Дрейф по долготе',
            age: 'Возраст элементов', days: 'сут', owner: 'Страна/владелец', perDay: '°/сут', east: 'в.д.', west: 'з.д.' },
    st: { work: 'работает', incl: 'наклонная орбита', dead: 'не управляется' },
    ras: 'Рассвет',
  },
  en: {
    eights: 'figure-eights of inclined (when zoomed)',
    stW: 'operational', stI: 'inclined orbit', stD: 'uncontrolled',
    all: 'all groups', none: 'clear all', loading: 'Loading data…', err: 'Could not load data: ',
    shown: 'shown', of: 'of', age: 'Orbital elements', src: 'source',
    nodata: 'no data', rasNone: 'CelesTrak returned no Rassvet satellites',
    card: { norad: 'NORAD', intl: 'Intl. designator', group: 'Group', state: 'State',
            lon: 'Longitude', lat: 'Latitude', inc: 'Inclination', alt: 'Altitude', drift: 'Longitude drift',
            age: 'Elements age', days: 'd', owner: 'Owner', perDay: '°/day', east: 'E', west: 'W' },
    st: { work: 'operational', incl: 'inclined orbit', dead: 'uncontrolled' },
    ras: 'Rassvet',
  },
  de: {
    eights: 'Achten geneigter Bahnen (beim Zoomen)',
    stW: 'aktiv', stI: 'geneigte Bahn', stD: 'unkontrolliert',
    all: 'alle Gruppen', none: 'alle abwählen', loading: 'Lade Daten…', err: 'Daten nicht ladbar: ',
    shown: 'angezeigt', of: 'von', age: 'Bahnelemente', src: 'Quelle',
    nodata: 'keine Daten', rasNone: 'CelesTrak lieferte keine Rassvet-Satelliten',
    card: { norad: 'NORAD', intl: 'Int. Kennung', group: 'Gruppe', state: 'Zustand',
            lon: 'Länge', lat: 'Breite', inc: 'Neigung', alt: 'Höhe', drift: 'Längendrift',
            age: 'Alter der Elemente', days: 'T', owner: 'Besitzer', perDay: '°/Tag', east: 'O', west: 'W' },
    st: { work: 'aktiv', incl: 'geneigte Bahn', dead: 'unkontrolliert' },
    ras: 'Rassvet',
  },
};

function geoT() { return GEO_T[state.lang] || GEO_T.ru; }

function geoEsc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function(c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

/* ═══════════════ TLE из орбитальных элементов (GP/OMM) ═══════════════ */

function geoPad(s, n, ch) { s = String(s); while (s.length < n) s = (ch || ' ') + s; return s; }

function geoExpField(v) {            // формат TLE «-11606-4»: знак, 5 цифр мантиссы, знак и цифра порядка
  if (!v || !isFinite(v)) return ' 00000-0';
  var sign = v < 0 ? '-' : ' ', a = Math.abs(v);
  var ex = Math.floor(Math.log(a) / Math.LN10) + 1;
  var mant = Math.round(a / Math.pow(10, ex) * 1e5);
  if (mant >= 100000) { mant = Math.round(mant / 10); ex += 1; }
  if (mant === 0) return ' 00000-0';
  return sign + geoPad(mant, 5, '0') + (ex < 0 ? '-' : '+') + Math.min(9, Math.abs(ex));
}

function geoChecksum(line) {
  var s = 0;
  for (var k = 0; k < line.length; k++) {
    var c = line.charAt(k);
    if (c >= '0' && c <= '9') s += +c; else if (c === '-') s += 1;
  }
  return s % 10;
}

/** r: { id, int, ep, mm, e, i, o, w, m, bs, md } -> [строка1, строка2] */
function geoTle(r) {
  var d = new Date(/Z$|[+-]\d\d:\d\d$/.test(r.ep) ? r.ep : r.ep + 'Z');
  var y = d.getUTCFullYear();
  var doy = (d.getTime() - Date.UTC(y, 0, 1)) / 86400000 + 1;
  var epoch = geoPad(y % 100, 2, '0') + geoPad(doy.toFixed(8), 12, '0');
  var im = /^(\d{4})-(\d{3})([A-Z]*)/.exec(r.int || '');
  var intl = im ? (im[1].slice(2) + im[2] + im[3]) : '00000A';
  while (intl.length < 8) intl += ' ';
  var md = Math.max(-0.99999999, Math.min(0.99999999, +r.md || 0));
  var ndot = (md < 0 ? '-' : ' ') + Math.abs(md).toFixed(8).slice(1);
  /* v7.2.22: в TLE на номер NORAD пять колонок; у новых объектов номер шестизначный (100086, 101565),
     из-за него колонки съезжали и SGP4 падал. Номер для расчёта не нужен — берём последние 5 цифр. */
  var id5 = geoPad((+r.id || 0) % 100000, 5, '0');
  var l1 = '1 ' + id5 + 'U ' + intl + ' ' + epoch + ' ' + ndot + ' ' + ' 00000-0' + ' ' +
           geoExpField(+r.bs) + ' 0 ' + ' 999';
  var l2 = '2 ' + id5 + ' ' + geoPad((+r.i).toFixed(4), 8) + ' ' + geoPad((+r.o).toFixed(4), 8) + ' ' +
           geoPad(Math.round((+r.e) * 1e7), 7, '0') + ' ' + geoPad((+r.w).toFixed(4), 8) + ' ' +
           geoPad((+r.m).toFixed(4), 8) + ' ' + geoPad((+r.mm).toFixed(8), 11) + '00000';
  return [l1 + geoChecksum(l1), l2 + geoChecksum(l2)];
}

function geoMakeRec(s) {
  try {
    if (typeof satellite === 'undefined') return null;
    var t = geoTle(s);
    var rec = satellite.twoline2satrec(t[0], t[1]);
    return rec && !rec.error ? rec : null;
  } catch (e) { return null; }
}

/* ═══════════════ Классификация (как в tools/fetch_geo.py) ═══════════════ */

function geoStatusOf(inc, mm) {
  if (inc > 3.0 || Math.abs(mm - GEO_SIDEREAL_MM) > 0.003) return 'dead';
  if (inc > 0.5) return 'incl';
  return 'work';
}

function geoCompileRules(rules) {
  return rules.map(function(r) {
    var rx = null;
    try { rx = new RegExp(r.re || '.*', 'i'); } catch (e) { rx = /.*/; }
    return { id: r.id, rx: rx };
  });
}

function geoGroupOf(name, comp) {
  for (var k = 0; k < comp.length; k++) if (comp[k].rx.test(name)) return comp[k].id;
  return 'other';
}

function geoFromGp(o, comp) {
  var inc = +o.INCLINATION, mm = +o.MEAN_MOTION;
  return {
    n: String(o.OBJECT_NAME || '').trim(), id: +o.NORAD_CAT_ID, int: o.OBJECT_ID || '',
    g: comp ? geoGroupOf(String(o.OBJECT_NAME || ''), comp) : 'other',
    st: geoStatusOf(inc, mm), ow: '', ops: '',
    ep: String(o.EPOCH || '').slice(0, 19), mm: mm, e: +o.ECCENTRICITY, i: inc,
    o: +o.RA_OF_ASC_NODE, w: +o.ARG_OF_PERICENTER, m: +o.MEAN_ANOMALY,
    bs: +o.BSTAR || 0, md: +o.MEAN_MOTION_DOT || 0,
  };
}

/* ═══════════════ Загрузка ═══════════════ */

function geoFetchJson(url, ms) {
  var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  var timer = ctl ? setTimeout(function() { ctl.abort(); }, ms || 20000) : null;
  return fetch(url, ctl ? { signal: ctl.signal } : {}).then(function(r) {
    if (timer) clearTimeout(timer);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }, function(e) { if (timer) clearTimeout(timer); throw e; });
}

function geoLoadGeo() {
  if (GEO.loaded || GEO.loading) return;
  GEO.loading = true; GEO.error = '';
  geoRefreshInfo();
  var finish = function() {
    GEO.sats.forEach(function(s) { s.rec = geoMakeRec(s); });
    GEO.sats = GEO.sats.filter(function(s) { return s.rec; });
    var ids = {};
    GEO.groups.forEach(function(g) { ids[g.id] = true; if (!(g.id in GEO.grp)) GEO.grp[g.id] = true; });
    GEO.loaded = true; GEO.loading = false;
    geoBuildUi(); geoRefreshInfo(); renderGeo();
  };
  var fail = function(e) {
    GEO.loading = false; GEO.error = (e && e.message) || String(e);
    geoRefreshInfo();
  };
  geoFetchJson('/data/geo-sats.json?v=7217', 15000).then(function(j) {
    if (!j || !j.sats || !j.sats.length) throw new Error('empty');
    GEO.groups = j.groups || []; GEO.sats = j.sats;
    GEO.source = j.source || 'geo-sats.json'; GEO.generated = j.generated || '';
    finish();
  }, function() {
    /* файла нет — живая загрузка с CelesTrak + правила из geo-groups.json */
    return geoFetchJson('/data/geo-groups.json?v=7217', 10000).then(function(rules) {
      GEO.groups = rules.map(function(r) { return { id: r.id, ru: r.ru, en: r.en || r.ru, de: r.de || r.en || r.ru }; });
      var comp = geoCompileRules(rules);
      return geoFetchJson(GEO_CELESTRAK_GEO, 40000).then(function(arr) {
        GEO.sats = arr.map(function(o) { return geoFromGp(o, comp); });
        GEO.source = 'CelesTrak GP (live)'; GEO.generated = new Date().toISOString();
        finish();
      });
    });
  }).catch(fail);
}

function geoLoadRas() {
  var R = GEO.ras;
  if (R.loaded || R.loading) return;
  R.loading = true; R.error = '';
  geoRefreshInfo();
  geoFetchJson(GEO_CELESTRAK_RAS, 20000).then(function(arr) {
    if (!Array.isArray(arr)) arr = [];
    R.sats = arr.map(function(o) { return geoFromGp(o, null); });
    R.sats.forEach(function(s) { s.g = 'ras'; s.st = 'ras'; s.rec = geoMakeRec(s); });
    R.sats = R.sats.filter(function(s) { return s.rec; });
    R.loaded = true; R.loading = false;
    if (!R.sats.length) R.error = geoT().rasNone;
    geoRefreshInfo(); renderGeo();
  }).catch(function(e) {
    R.loading = false; R.error = (e && e.message) || String(e);
    geoRefreshInfo();
  });
}

/* ═══════════════ Положения ═══════════════ */

function geoPos(s, date) {
  var key = Math.floor(date.getTime() / 60000);
  if (s._k === key) return s._p;
  var p = null;
  try {
    var pv = satellite.propagate(s.rec, date);
    if (pv && pv.position) {
      var g = satellite.eciToGeodetic(pv.position, satellite.gstime(date));
      p = { lon: satellite.degreesLong(g.longitude), lat: satellite.degreesLat(g.latitude), alt: g.height };
    }
  } catch (e) { p = null; }
  s._k = key; s._p = p;
  return p;
}

/** Суточный след субточки: ±12 ч от date, шаг 30 мин (кеш на 30-минутный ключ). */
function geoTrack(s, date) {
  var key = Math.floor(date.getTime() / 1800000);
  if (s._tk === key && s._tr) return s._tr;
  var t0 = date.getTime() - 12 * 3600000, out = [];
  for (var j = 0; j <= 48; j++) {
    try {
      var d = new Date(t0 + j * 1800000);
      var pv = satellite.propagate(s.rec, d);
      if (!pv || !pv.position) continue;
      var g = satellite.eciToGeodetic(pv.position, satellite.gstime(d));
      out.push([satellite.degreesLong(g.longitude), satellite.degreesLat(g.latitude)]);
    } catch (e) { /* пропускаем точку */ }
  }
  s._tk = key; s._tr = out;
  return out;
}

function geoTrackPath(pts, tr) {
  var d = '';
  for (var k = 0; k < pts.length; k++) {
    var p = state.projection([pts[k][0], pts[k][1]]);
    if (!p) continue;
    var q = tr.apply(p);
    d += (d ? 'L' : 'M') + q[0].toFixed(1) + ',' + q[1].toFixed(1);
  }
  return d;
}

/* ═══════════════ Рисование ═══════════════ */

function renderGeo() {
  if (!state.svg) return;
  var layer = state.svg.select('#layer-geo');
  layer.selectAll('*').remove();
  GEO.hit = [];
  var wantG = GEO.on, wantR = GEO.ras.on;
  if (!wantG && !wantR) return;
  if (typeof satellite === 'undefined') return;
  if (wantG && !GEO.loaded) geoLoadGeo();
  if (wantR && !GEO.ras.loaded) geoLoadRas();

  var date = state.astro.date;
  var tr = d3.zoomTransform(state.svg.node());
  var W = state.width, H = state.height;
  var paths = { work: [], incl: [], dead: [], ras: [] };
  var labels = [];
  var k = tr.k;
  var rGeo = k >= 4 ? 3.6 : 2.6, rRas = k >= 4 ? 4.4 : 3.4;
  var showNames = k >= 3.5;

  function add(list, s, isRas) {
    var p = geoPos(s, date);
    if (!p) return;
    var proj = state.projection([p.lon, p.lat]);
    if (!proj) return;
    var xy = tr.apply(proj);
    var x = xy[0], y = xy[1];
    if (x < -20 || y < -20 || x > W + 20 || y > H + 20) return;
    var r = isRas ? rRas : rGeo;
    paths[isRas ? 'ras' : s.st].push('M' + (x - r).toFixed(1) + ',' + y.toFixed(1) +
      'a' + r + ',' + r + ' 0 1,0 ' + (2 * r) + ',0a' + r + ',' + r + ' 0 1,0 ' + (-2 * r) + ',0');
    GEO.hit.push({ x: x, y: y, s: s, p: p, ras: isRas });
    if (showNames && labels.length < 160) labels.push({ x: x, y: y, t: s.n, ras: isRas });
  }

  if (wantG && GEO.loaded) {
    GEO.sats.forEach(function(s) {
      if (GEO.st[s.st] && GEO.grp[s.g]) add(null, s, false);
    });
  }
  if (wantR && GEO.ras.loaded) {
    GEO.ras.sats.forEach(function(s) { add(null, s, true); });
  }

  /* восьмёрки: выбранный (карточка) — всегда; наклонные (i >= 1°) в кадре — при приближении */
  if (wantG && GEO.loaded) {
    var drawn = {};
    var drawEight = function(s, bold) {
      if (drawn[s.id]) return; drawn[s.id] = 1;
      var d = geoTrackPath(geoTrack(s, date), tr);
      if (!d) return;
      layer.append('path').attr('d', d).attr('fill', 'none')
        .attr('stroke', GEO_COL[s.st] || '#ffd24a').attr('stroke-opacity', bold ? 0.95 : 0.5)
        .attr('stroke-width', bold ? 1.8 : 1).attr('pointer-events', 'none');
    };
    if (GEO.card != null) {
      GEO.sats.forEach(function(s) { if (s.id === GEO.card) drawEight(s, true); });
    }
    if (GEO.eights && k >= 3) {
      var cnt = 0;
      GEO.hit.forEach(function(h) {
        if (!h.ras && h.s.i >= 1 && cnt < 60) { drawEight(h.s, false); cnt++; }
      });
    }
  }

  ['dead', 'incl', 'work', 'ras'].forEach(function(st) {
    if (!paths[st].length) return;
    layer.append('path').attr('d', paths[st].join(''))
      .attr('fill', GEO_COL[st]).attr('fill-opacity', st === 'dead' ? 0.7 : 0.95)
      .attr('stroke', 'rgba(0,0,0,0.55)').attr('stroke-width', 0.5)
      .attr('pointer-events', 'none');
  });
  labels.forEach(function(l) {
    layer.append('text').attr('x', l.x + 5).attr('y', l.y - 4)
      .attr('fill', l.ras ? GEO_COL.ras : '#e8eef6').attr('font-size', '8px').attr('font-family', 'monospace')
      .attr('stroke', 'rgba(0,0,0,0.7)').attr('stroke-width', 2.2).attr('paint-order', 'stroke')
      .attr('pointer-events', 'none').text(l.t);
  });
  if (GEO.uiLang !== state.lang) geoBuildUi();
  geoRefreshInfo();
}

/* ═══════════════ Карточка по клику ═══════════════ */

function geoHideCard() {
  var c = document.getElementById('geo-card');
  if (c) c.style.display = 'none';
  var had = GEO.card != null;
  GEO.card = null;
  if (had) renderGeo();            // убрать восьмёрку выбранного
}

function geoShowCard(h) {
  var c = document.getElementById('geo-card');
  if (!c) return;
  var T = geoT(), C = T.card, s = h.s, p = h.p;
  var epMs = Date.parse(s.ep + 'Z');
  var age = isNaN(epMs) ? null : (state.astro.date.getTime() - epMs) / 86400000;
  var drift = (s.mm - GEO_SIDEREAL_MM) * 360;
  var lonTxt = Math.abs(p.lon).toFixed(3) + '° ' + (p.lon >= 0 ? C.east : C.west);
  var grp = '';
  if (!h.ras) {
    var g = GEO.groups.filter(function(x) { return x.id === s.g; })[0];
    grp = g ? (g[state.lang] || g.ru) : s.g;
  } else grp = T.ras;
  var rows = [];
  function row(k, v) { rows.push('<div><span style="color:#8fb0c8">' + geoEsc(k) + ':</span> <b>' + geoEsc(v) + '</b></div>'); }
  row(C.norad, s.id);
  if (s.int) row(C.intl, s.int);
  row(C.group, grp);
  if (!h.ras) row(C.state, T.st[s.st] || s.st);
  row(C.lon, lonTxt);
  row(C.lat, (p.lat >= 0 ? '+' : '') + p.lat.toFixed(3) + '°');
  row(C.inc, s.i.toFixed(3) + '°');
  if (h.ras) row(C.alt, Math.round(p.alt) + ' km');
  else row(C.drift, (drift >= 0 ? '+' : '') + drift.toFixed(3) + ' ' + C.perDay);
  if (age != null) row(C.age, Math.abs(age).toFixed(1) + ' ' + C.days);
  if (s.ow) row(C.owner, s.ow);
  c.innerHTML = '<div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;">' +
    '<div style="font-weight:bold;color:' + (h.ras ? GEO_COL.ras : GEO_COL[s.st] || '#ffd24a') + ';margin-bottom:4px;">' +
    (h.ras ? '🛰 ' : '📡 ') + geoEsc(s.n) + '</div>' +
    '<span id="geo-card-x" style="cursor:pointer;padding:0 4px;color:#9bb">✕</span></div>' + rows.join('');
  c.style.display = 'block';
  var x = document.getElementById('geo-card-x');
  if (x) x.onclick = function(ev) { ev.stopPropagation(); geoHideCard(); };
  GEO.card = s.id;
  renderGeo();                       // нарисовать восьмёрку выбранного
}

function geoOnMapClick(ev) {
  if (!GEO.hit.length) return;
  var svg = state.svg && state.svg.node();
  if (!svg) return;
  var pt = d3.pointer(ev, svg);
  var best = null, bd = 16 * 16;
  for (var k = 0; k < GEO.hit.length; k++) {
    var h = GEO.hit[k], dx = h.x - pt[0], dy = h.y - pt[1], d = dx * dx + dy * dy;
    if (d < bd) { bd = d; best = h; }
  }
  if (best) geoShowCard(best); else geoHideCard();
}

/* ═══════════════ Панель ═══════════════ */

function geoChkHtml(id, checked, text, extra) {
  return '<label class="checkbox-label" style="' + (extra || '') + '"><input type="checkbox" id="' + id + '"' +
    (checked ? ' checked' : '') + '><span class="checkbox-custom"></span><span>' + geoEsc(text) + '</span></label>';
}

function geoBuildUi() {
  var box = document.getElementById('geo-opts');
  if (!box) return;
  GEO.uiLang = state.lang;
  var T = geoT();
  var counts = {};
  GEO.sats.forEach(function(s) { counts[s.g] = (counts[s.g] || 0) + 1; });
  var h = '<div id="geo-info" style="font-size:11px;color:#8fb0c8;margin:2px 0 4px;"></div>';
  h += '<div>' + geoChkHtml('geo-st-work', GEO.st.work, '● ' + T.stW) +
       geoChkHtml('geo-st-incl', GEO.st.incl, '● ' + T.stI) +
       geoChkHtml('geo-st-dead', GEO.st.dead, '● ' + T.stD) + '</div>';
  h += geoChkHtml('geo-eights', GEO.eights, '∞ ' + T.eights);
  h += '<div style="margin:4px 0;font-size:12px;"><a href="#" id="geo-all">' + geoEsc(T.all) +
       '</a> · <a href="#" id="geo-none">' + geoEsc(T.none) + '</a></div>';
  GEO.groups.forEach(function(g) {
    if (!counts[g.id]) return;
    h += geoChkHtml('geo-g-' + g.id, GEO.grp[g.id] !== false, (g[state.lang] || g.ru) + ' (' + counts[g.id] + ')');
  });
  box.innerHTML = h;

  var wire = function(id, fn) { var el = document.getElementById(id); if (el) el.addEventListener('change', fn); };
  ['work', 'incl', 'dead'].forEach(function(k) {
    wire('geo-st-' + k, function(e) { GEO.st[k] = e.target.checked; renderGeo(); });
  });
  wire('geo-eights', function(e) { GEO.eights = e.target.checked; renderGeo(); });
  GEO.groups.forEach(function(g) {
    wire('geo-g-' + g.id, function(e) { GEO.grp[g.id] = e.target.checked; renderGeo(); });
  });
  var setAll = function(v) {
    GEO.groups.forEach(function(g) {
      GEO.grp[g.id] = v;
      var el = document.getElementById('geo-g-' + g.id); if (el) el.checked = v;
    });
    renderGeo();
  };
  var a1 = document.getElementById('geo-all'), a2 = document.getElementById('geo-none');
  if (a1) a1.addEventListener('click', function(e) { e.preventDefault(); setAll(true); });
  if (a2) a2.addEventListener('click', function(e) { e.preventDefault(); setAll(false); });
  geoRefreshInfo();
}

function geoRefreshInfo() {
  var el = document.getElementById('geo-info');
  var T = geoT();
  if (el) {
    var txt = '';
    if (GEO.loading) txt = T.loading;
    else if (GEO.error) txt = T.err + GEO.error;
    else if (GEO.loaded) {
      var vis = GEO.hit.filter(function(h) { return !h.ras; }).length;
      var d = GEO.generated ? GEO.generated.slice(0, 10) : '';
      txt = T.shown + ' ' + vis + ' ' + T.of + ' ' + GEO.sats.length + (d ? ' · ' + T.age + ': ' + d : '');
    }
    el.textContent = txt;
  }
  var re = document.getElementById('ras-info');
  if (re) {
    var R = GEO.ras, t2 = '';
    if (R.loading) t2 = T.loading;
    else if (R.error) t2 = T.err + R.error;
    else if (R.loaded) t2 = R.sats.length + ' · CelesTrak';
    re.textContent = t2;
  }
}

function geoInit() {
  var cg = document.getElementById('chk-geo');
  if (cg) cg.addEventListener('change', function(e) {
    GEO.on = e.target.checked;
    var o = document.getElementById('geo-opts');
    if (o) o.style.display = GEO.on ? 'block' : 'none';
    if (!GEO.on) geoHideCard();
    renderGeo();
  });
  var cr = document.getElementById('chk-rassvet');
  if (cr) cr.addEventListener('change', function(e) {
    GEO.ras.on = e.target.checked;
    var r = document.getElementById('ras-info');
    if (r) r.style.display = GEO.ras.on ? 'block' : 'none';
    if (!GEO.ras.on) geoHideCard();
    renderGeo();
  });
  var map = document.getElementById('map');
  if (map) map.addEventListener('click', geoOnMapClick, true);
}
