'use strict';
/*
 * Wieczór Gier — własny odbiornik Google Cast (Custom Web Receiver).
 *
 * Strona jest PUBLICZNA (opublikowany odbiornik Cast), dlatego:
 *  - nie zawiera żadnych danych Bartka ani stanu gry,
 *  - bez połączenia z tabletem pokazuje tylko ekran oczekiwania,
 *  - ukryte odpowiedzi Wieczoru Gier i hasło kalamburów nigdy tu nie
 *    trafiają (tablet wysyła wyłącznie odsłonięte odpowiedzi i sam
 *    rysunek — ten sam protokół co do odbiornika na przystawce).
 *
 * Protokół wiadomości (kanał urn:x-cast:pl.familiada.tv, JSON):
 *  hello {name}            — powitanie tabletu, odbiornik odpowiada hello
 *  state {state:{...}}     — tablica Wieczoru Gier (tylko odsłonięte)
 *  draw  {action:seg|segs|sync|clear|undo, ...} — rysunek kalamburów
 *          sync może przyjść w częściach {part, parts, strokes}
 *          (limit rozmiaru wiadomości Cast), składamy je tutaj
 *  sound {sound:1..9}      — dźwięk gry odtwarzany na TV (9=wiwaty finału)
 *  ping / pong, bye        — podtrzymanie / rozłączenie
 *
 * Logika protokołu (createState/applyMessage/toneSample) jest czysta
 * i testowana w Node (tests/cast/), renderowanie DOM i CAF działają
 * tylko w przeglądarce telewizora.
 */
var GAME_NAMESPACE = 'urn:x-cast:pl.familiada.tv';
var RECEIVER_VERSION = 2;

function createState() {
  return {
    mode: 'waiting', // waiting | board | draw
    board: null,
    strokes: [],
    hostName: null,
    messages: 0,
    ignored: 0,
    sounds: 0,
    lastSound: 0,
    syncBuffer: null // {parts: n, got: {index: strokes}, count: k}
  };
}

function clamp01(v) {
  v = Number(v);
  if (!isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function normalizeStroke(o) {
  if (!o || typeof o !== 'object') return null;
  var pts = [];
  var raw = Array.isArray(o.pts) ? o.pts : [];
  for (var i = 0; i + 1 < raw.length; i += 2) {
    pts.push(clamp01(raw[i]), clamp01(raw[i + 1]));
  }
  return {
    c: (typeof o.c === 'number' && isFinite(o.c)) ? (o.c | 0) : -16777216,
    w: (typeof o.w === 'number' && o.w > 0) ? o.w : 0.012,
    pts: pts
  };
}

/* Dokleja punkty do ostatniej kreski, jeśli ją kontynuują
 * (ta sama semantyka co BoardView odbiornika przystawkowego). */
function appendPoints(st, color, width, pts) {
  if (!pts || pts.length < 2) return;
  var last = st.strokes.length ? st.strokes[st.strokes.length - 1] : null;
  var continues = last && last.c === color &&
    Math.abs(last.w - width) < 0.0001 && last.pts.length >= 2 &&
    Math.abs(last.pts[last.pts.length - 2] - pts[0]) < 0.01 &&
    Math.abs(last.pts[last.pts.length - 1] - pts[1]) < 0.01;
  if (!continues) {
    last = { c: color, w: width, pts: [] };
    st.strokes.push(last);
  }
  for (var i = 0; i < pts.length; i++) last.pts.push(pts[i]);
}

function applyDraw(st, msg) {
  st.mode = 'draw';
  st.board = null;
  var action = msg.action || '';
  if (action === 'clear') {
    st.strokes = [];
    st.syncBuffer = null;
  } else if (action === 'undo') {
    if (st.strokes.length) st.strokes.pop();
  } else if (action === 'sync') {
    var strokes = [];
    var arr = Array.isArray(msg.strokes) ? msg.strokes : [];
    for (var i = 0; i < arr.length; i++) {
      var s = normalizeStroke(arr[i]);
      if (s) strokes.push(s);
    }
    var parts = (typeof msg.parts === 'number' && msg.parts > 1)
      ? (msg.parts | 0) : 1;
    if (parts === 1) {
      st.strokes = strokes;
      st.syncBuffer = null;
    } else {
      var part = (typeof msg.part === 'number') ? (msg.part | 0) : 0;
      if (!st.syncBuffer || st.syncBuffer.parts !== parts || part === 0) {
        st.syncBuffer = { parts: parts, got: {}, count: 0 };
      }
      if (!(part in st.syncBuffer.got)) st.syncBuffer.count++;
      st.syncBuffer.got[part] = strokes;
      if (st.syncBuffer.count >= parts) {
        var all = [];
        for (var p = 0; p < parts; p++) {
          var chunk = st.syncBuffer.got[p] || [];
          for (var j = 0; j < chunk.length; j++) all.push(chunk[j]);
        }
        st.strokes = all;
        st.syncBuffer = null;
      }
    }
  } else if (action === 'segs') {
    var pts = [];
    var raw = Array.isArray(msg.pts) ? msg.pts : [];
    for (var k = 0; k + 1 < raw.length; k += 2) {
      pts.push(clamp01(raw[k]), clamp01(raw[k + 1]));
    }
    appendPoints(st,
      (typeof msg.c === 'number') ? (msg.c | 0) : -16777216,
      (typeof msg.w === 'number' && msg.w > 0) ? msg.w : 0.012, pts);
  } else if (action === 'seg') {
    var x1 = clamp01(msg.x1), y1 = clamp01(msg.y1);
    var x2 = clamp01(msg.x2), y2 = clamp01(msg.y2);
    var color = (typeof msg.c === 'number') ? (msg.c | 0) : -16777216;
    var width = (typeof msg.w === 'number' && msg.w > 0) ? msg.w : 0.012;
    var last = st.strokes.length ? st.strokes[st.strokes.length - 1] : null;
    var continues = last && last.c === color &&
      Math.abs(last.w - width) < 0.0001 && last.pts.length >= 2 &&
      Math.abs(last.pts[last.pts.length - 2] - x1) < 0.01 &&
      Math.abs(last.pts[last.pts.length - 1] - y1) < 0.01;
    if (continues) {
      last.pts.push(x2, y2);
    } else {
      st.strokes.push({ c: color, w: width, pts: [x1, y1, x2, y2] });
    }
  } else {
    st.ignored++;
  }
}

/*
 * Przetwarza jedną wiadomość z tabletu. Zwraca efekt uboczny do
 * wykonania przez warstwę przeglądarki: {sound:n}, {reply:{...}}
 * albo null. Błędna/nieznana wiadomość jest ignorowana, połączenie
 * działa dalej (jak w odbiorniku przystawkowym).
 */
function applyMessage(st, raw) {
  var msg = raw;
  if (typeof raw === 'string') {
    try { msg = JSON.parse(raw); } catch (e) { st.ignored++; return null; }
  }
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
    st.ignored++;
    return null;
  }
  st.messages++;
  switch (msg.type) {
    case 'hello':
      st.hostName = (typeof msg.name === 'string' && msg.name)
        ? msg.name : 'Tablet';
      return { reply: { type: 'hello', name: 'Wieczór Gier (Cast)',
                        version: RECEIVER_VERSION } };
    case 'state':
      if (!msg.state || typeof msg.state !== 'object') {
        st.ignored++;
        return null;
      }
      st.mode = 'board';
      st.board = msg.state;
      st.syncBuffer = null;
      return null;
    case 'draw':
      applyDraw(st, msg);
      return null;
    case 'sound': {
      var n = (typeof msg.sound === 'number') ? (msg.sound | 0) : 0;
      if (n >= 1 && n <= 9) {
        st.sounds++;
        st.lastSound = n;
        var vol = (typeof msg.volume === 'number')
          ? Math.max(0, Math.min(100, msg.volume | 0)) : 100;
        st.lastVolume = vol;
        return { sound: n, volume: vol };
      }
      st.ignored++;
      return null;
    }
    case 'ping':
      return { reply: { type: 'pong' } };
    case 'bye':
      st.mode = 'waiting';
      st.board = null;
      st.strokes = [];
      st.hostName = null;
      st.syncBuffer = null;
      return null;
    default:
      st.ignored++;
      return null;
  }
}

/* ---------- dźwięki gry (ta sama synteza co ToneSynth) ---------- */
/* Dzwiek bledu (6.9): plik MP3 wybrany przez Bartka
   (probka 1, buzzer Freesound CC0), osadzony base64 - ten sam co w APK. */
var ERROR_SOUND_B64 =
  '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' +
  'lpUqWTBQaBUitpaoGwXS10tnOTFEYWBJkKWl6kATGLaVRf5kqAGnoRkLLIqHKYYjK0VNZWx54g1pHJer0Q/b6YFW26irTu7hs9lH' +
  '+UF/Rlk9hWGjRTHBB/CnD74ccEBgGBfgsGxouLQGHg3wof4I4THf8oJRLUBw2fyz4ub/kywjHQnNRzg6zGgFQjgMUfLKpn2ChSYp' +
  'cpQZg0EwhiSioFAXGAok1zAFTzZU+QTo9bB0XQYNkX1SZccwNTzUANZlVzI0FVgAusoGWmXOqFkymKgK9ZK8rDVUi+SaRpoeZCRs' +
  '48+gFEXSQ4mpaWBd5K5bLNnRQSoKvbEy1KjCYTcnnL2lxU6ZRlPqYxdTFqyJzfNxXqgmZcFggoqyAMZP8yFRFjsJXK0gAgWc8IEG' +
  'jTPOilUXGZcrcARIDk5kATOoFZU/TlT5z/8tSgx8ZjVF2qlqrOsAhTHWY1UvaN/wUal2OJEl4DI/tRKyOc0AhM45FX/YGJPoHhYR' +
  'Dpf8zlaIgCONxoDC1QBAv+NAECtVNmwsQmIUCiy6COafC3y0RqmSacR6VQo0TeTCjWHJ7CnVqeP5EpI7zkOMvJBi//u0ZBaP9KlE' +
  'uAMvSfBFh6UhDCziwAABpAAAACAAADSAAAAE6g6MDIPA+AgbHD7bIqEI0NkCNAo2ysu4mFIiGiMkPmUSqIqMkBtlabIqEIyMEZIb' +
  'MioQh5R8YPZIhCHiiOCaSaRUsNF0Dbt8UREVSXgmkdOHF4Tq6TSSmAhZAo1DxUk+ZF7vjxRH9vWBgUE5H7VWUMFBAwQMGEFkfsqy' +
  'yyyg0cmudsss//MmWA6B/kaYSMjP//m0+f55auORyFI0jgTzRUerjlMhL3I6nIqaVUVaTEFNRTMuMTAwqqqqqqqqqqqqqqqqqqqq' +
  'qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq' +
  'qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq' +
  'qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq' +
  'qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq' +
  'qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq';
/* Wiwaty wygranej finalu (7.13): prawdziwe nagranie tlumu
   CC0 zapetlone crossfade 1,5 s do 10,5 s (plik zaakceptowany przez Bartka), osadzone base64. */
var CHEER_SOUND_B64 =
  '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' +
  'fb9r2dMzOsurTxKeHHusAnRE/iIYDT7m/p6wVPc7Y//zqj3/+HcVV5JSUk+EdXSIAQQbJaSnUN1VC8Axi7gPRLBLowCRaFAtREsc' +
  'pcRh82W40oPhYSBFy9KMm4vtL87KvazJ6OqvRRGMH0Vs1zG2qm6ktE3lTv/7UsTDgApUhRwU9IACVkGjVzDQABoEwzKuKDGr8QDv' +
  '8HEEGSIqtnAJzGEXqrCyHUnhNj3SaBDiJNEVQ+S8sTdH0rmZXK7b18fQHpLV4BHDyjRjvC1LWgIwesNGtYLLEQdriV3iItASzohJ' +
  'T3wo/8q4FQVmiHCJcMgsEgFPhU8ilpCgBIPCZCzzkgUwicuafMOwsBcVcROnjwz0twqMrATX8qxRL/xUUNQELYwC14zpCZlMQU1F' +
  'My4xMDBVVVVVVVVVVVVVVVVVVVVVVVVVVVVV//tSxK0DCbh/FlzGAAF0F+AA8yKAVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVX/+1LEtYMKAI7yIzxnwQAJWcgUmDhVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==';
/* Typy 5/6/7 (dawne fajerwerki finalu) usuniete w 7.12: no-op. */
var SOUND_DURATIONS = { 1: 0.55, 2: 1.06, 3: 0.35, 4: 0.5, 8: 2.9, 9: 10.5 };

function hashNoise(n){var v=Math.sin(n*127.1)*43758.5453;return v-Math.floor(v);}
function toneSample(type, t) {
  var v = 0;
  if (type === 1) { // DING — dobra odpowiedź
    var env1 = Math.exp(-t * 9.0);
    v = env1 * (0.55 * Math.sin(2 * Math.PI * 1567.98 * t) +
                0.30 * Math.sin(2 * Math.PI * 2093.0 * t) +
                0.15 * Math.sin(2 * Math.PI * 2637.0 * t));
  } else if (type === 2) { // BUZZ — MP3 z ERROR_SOUND_B64 (playSound)
    v = 0;
  } else if (type === 3) { // SIGNAL
    var env3 = Math.min(1.0, t * 60.0) * Math.exp(-t * 7.0);
    v = env3 * 0.6 * Math.sin(2 * Math.PI * 1318.5 * t);
  } else if (type === 8) { // DRAW — losowanie gracza (7.5)
    var at = 0;
    for (var step = 0; step < 17; step++) {
      var local = t - at;
      if (local >= 0 && local < 0.09) {
        var freq = 1500 + step * 45;
        var env = Math.exp(-local * 55.0);
        v += 0.5 * env * Math.sin(2 * Math.PI * freq * local);
        v += 0.18 * env * (hashNoise(step * 977 + Math.floor(local * 44100)) * 2 - 1);
      }
      at += (60 + step * 10) / 1000;
    }
    var fin = t - at;
    if (fin >= 0) {
      var fenv = Math.min(1.0, fin * 80.0) * Math.exp(-fin * 6.0);
      v += fenv * (0.34 * Math.sin(2 * Math.PI * 1046.5 * fin)
                 + 0.26 * Math.sin(2 * Math.PI * 1318.5 * fin)
                 + 0.22 * Math.sin(2 * Math.PI * 1568.0 * fin));
    }
  } else if (type === 4) { // BUZZER — grzybek
    var f4 = t < 0.09 ? 880.0 : 1318.5;
    var env4 = Math.min(1.0, t * 80.0) * Math.exp(-t * 5.0);
    v = env4 * (0.55 * Math.sin(2 * Math.PI * f4 * t) +
                0.2 * Math.sin(2 * Math.PI * f4 * 2 * t));
  }
  return Math.max(-1, Math.min(1, v)) * 0.8;
}

/* Animowane tlo tablicy per tryb gry (6.1): snieg / sylwestrowe
   rozblysiki / pisanki / slonce i fale / konfetti i balony.
   Canvas za panelami LED, efekty widoczne wokol tablicy, nie
   zaslaniaja tresci. (Fajerwerki wygranej finalu usuniete w 7.12;
   tlo trybu Sylwester zostaje.) */
var fxMode='losowy';
var fxParts=[];
(function(){var seed=1234;function rnd(){seed=(seed*1103515245+12345)%2147483648;return seed/2147483648;}
for(var i=0;i<90;i++)fxParts.push({x:rnd(),y:rnd(),s:0.5+rnd(),z:0.5+rnd(),p:rnd()*6.283,c:i%6});})();
var FXC=['#ff5a5a','#ffbe14','#5adc78','#50aaff','#dc78ff','#ff8cc8'];
var FXP=['#ffb7c5','#add8ff','#fff0aa','#bef2c8','#e6c8ff','#ffd6aa'];
function fxSetMode(m){fxMode=m||'losowy';}
var surveyWasShown=false;
var hiddenFirstWas=false;
var htmlCache={};
function setHtml(el,html){
  if(!el)return false;
  if(htmlCache[el.id]===html)return false;
  htmlCache[el.id]=html;
  el.innerHTML=html;
  return true;
}
/* 7.12: prawdziwy render przyrostowy finalu. Struktura (naglowek,
   kolumny, 5 komorek na gracza, baner) buduje sie RAZ przy wejsciu
   w final; kolejne stany aktualizuja w miejscu tylko zmienione
   komorki (textContent/className istniejacego wezla). Niezmieniona
   komorka to ten sam wezel DOM, bez restartu animacji i bez zmiany
   klasy/stylu; animuje sie tylko nowo ujawniona odpowiedz. */
var finalDom = null;
function finalCellSig(c) {
  return c && c.text
    ? String(c.text) + '|' + (c.points == null ? '' : (c.points | 0)) : '';
}
function setTextIfChanged(el, v) {
  if (el && el.textContent !== v) el.textContent = v;
}
function buildFinalDom(fin, count) {
  fin.innerHTML = '';
  var head = document.createElement('div'); head.className = 'head';
  var pre = document.createElement('span');
  var total = document.createElement('span'); total.id = 'finalTotal';
  total.textContent = String(finalTotalShown || 0);
  var post = document.createElement('span');
  head.appendChild(pre); head.appendChild(total); head.appendChild(post);
  fin.appendChild(head);
  var cols = document.createElement('div'); cols.className = 'cols';
  fin.appendChild(cols);
  var colList = [];
  for (var p = 0; p < count; p++) {
    var col = document.createElement('div'); col.className = 'col';
    var pname = document.createElement('div'); pname.className = 'pname';
    col.appendChild(pname);
    var cells = [];
    for (var r = 0; r < 5; r++) {
      var cell = document.createElement('div');
      cell.className = 'cell hidden';
      var txt = document.createElement('span'); txt.className = 'txt';
      var pts = document.createElement('span'); pts.className = 'pts';
      cell.appendChild(txt); cell.appendChild(pts); col.appendChild(cell);
      cells.push({ cell: cell, txt: txt, pts: pts, sig: null });
    }
    cols.appendChild(col);
    colList.push({ pname: pname, cells: cells });
  }
  var banner = document.createElement('div'); banner.className = 'banner';
  banner.style.display = 'none';
  var bspan = document.createElement('span');
  bspan.textContent = '🎉 200 punktów zdobytych! Wygrana w finale!';
  banner.appendChild(bspan); fin.appendChild(banner);
  return { headPre: pre, headTotal: total, headPost: post,
           cols: colList, banner: banner, won: null };
}
function updateFinalCell(entry, c, delay, initial) {
  var sig = finalCellSig(c);
  if (entry.sig === sig) return false;
  entry.sig = sig;
  if (sig) {
    entry.txt.textContent = String(c.text);
    entry.pts.textContent = c.points == null ? '' : String(c.points | 0);
    if (initial) {
      entry.cell.style.animationDelay = delay + 'ms';
      entry.cell.className = 'cell';
    } else {
      // Restart animacji tylko tej komorki: noanim + reflow + cell.
      entry.cell.className = 'cell noanim';
      void entry.cell.offsetWidth;
      entry.cell.style.animationDelay = delay + 'ms';
      entry.cell.className = 'cell';
    }
  } else {
    entry.txt.textContent = '🔒';
    entry.pts.textContent = '';
    entry.cell.style.animationDelay = (initial ? delay : 0) + 'ms';
    entry.cell.className = initial ? 'cell hidden' : 'cell hidden noanim';
  }
  return true;
}
function renderFinalTable(fin, d) {
  var names = Array.isArray(d.final.names) ? d.final.names : [];
  var initial = !finalDom || finalDom.cols.length !== names.length;
  if (initial) finalDom = buildFinalDom(fin, names.length);
  if (d.final.hiddenFirst) {
    setTextIfChanged(finalDom.headPre,
      'FINAŁ — odpowiada ' + (names[1] || '') + ' • ');
    setTextIfChanged(finalDom.headPost, ' pkt');
  } else {
    setTextIfChanged(finalDom.headPre, 'FINAŁ — ');
    setTextIfChanged(finalDom.headPost, ' / 200 pkt');
  }
  var rows = Array.isArray(d.final.rows) ? d.final.rows : [];
  var newCount = 0;
  for (var p = 0; p < names.length; p++) {
    setTextIfChanged(finalDom.cols[p].pname,
      String(names[p] == null ? '' : names[p]));
    for (var r = 0; r < 5; r++) {
      var c = (rows[r] && rows[r][p]) || {};
      var entry = finalDom.cols[p].cells[r];
      var changed = entry.sig !== finalCellSig(c);
      var delay = initial ? (p * 5 + r) * 60
        : (changed && c.text ? newCount * 60 : 0);
      if (updateFinalCell(entry, c, delay, initial) && c.text) newCount++;
    }
  }
  var won = d.phase === 'FINAL_END' && (d.final.total | 0) >= 200;
  if (finalDom.won !== won) {
    finalDom.won = won;
    finalDom.banner.style.display = won ? '' : 'none';
  }
}
function resetFinalTable(fin) {
  if (finalDom) { finalDom = null; if (fin) fin.innerHTML = ''; }
}
var finalTotalShown=0;
function animateFinalTotalHead(target){
  var from=finalTotalShown;
  if(from===target)return;
  finalTotalShown=target;
  var start=performance.now();
  function step(now){
    var t=Math.max(0,Math.min((now-start)/700,1));
    var eased=1-Math.pow(1-t,3);
    var el=document.getElementById('finalTotal');
    if(el)el.textContent=Math.round(from+(target-from)*eased);
    if(t<1)requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}
function animateFinalTotal(target){
  var el=document.getElementById('poolVal');
  var start=performance.now();
  function step(now){
    var t=Math.max(0,Math.min((now-start)/850,1));
    var eased=1-Math.pow(1-t,3);
    el.textContent=Math.round(eased*target);
    if(t<1)requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}
function fxFrac(v){return v-Math.floor(v);}

function fxFrame(){
  var cv=document.getElementById('fx');
  if(cv){
    var on=fxMode&&fxMode!=='losowy';
    cv.style.display=on?'block':'none';
    if(on){
      if(cv.width!==window.innerWidth||cv.height!==window.innerHeight){
        cv.width=window.innerWidth;cv.height=window.innerHeight;}
      var g=cv.getContext('2d'),w=cv.width,h=cv.height;
      var t=performance.now()/1000,i,p,x,y;
      g.clearRect(0,0,w,h);
      if(fxMode==='boze-narodzenie'){
        g.fillStyle='#fff';
        for(i=0;i<fxParts.length;i++){p=fxParts[i];
          y=fxFrac(p.y+t*0.035*p.s);x=p.x+Math.sin(t*0.9+p.p)*0.012;
          g.globalAlpha=0.45+(i%5)*0.11;
          g.beginPath();g.arc(x*w,y*h,2.5+p.z*4.5,0,6.283);g.fill();}
        g.globalAlpha=1;
      }else if(fxMode==='sylwester'){
        for(var b=0;b<6;b++){
          var prog=fxFrac((t+b*0.73)/2.6);
          var cx=(0.10+0.16*b)*w,cy=(0.14+(b%3)*0.10)*h;
          var rad=prog*Math.min(w,h)*0.20;
          g.fillStyle=FXC[b%6];g.globalAlpha=0.9*(1-prog);
          for(var k=0;k<26;k++){var a=k*6.283/26+b;
            g.beginPath();g.arc(cx+Math.cos(a)*rad,
              cy+Math.sin(a)*rad+prog*prog*h*0.05,
              Math.max(0.6,3.5-prog*1.8),0,6.283);g.fill();}
        }
        for(i=0;i<40;i++){p=fxParts[i];
          y=fxFrac(p.y+t*0.06*p.s);g.fillStyle=FXC[p.c];g.globalAlpha=0.6;
          g.beginPath();g.arc(p.x*w,y*h,2.2,0,6.283);g.fill();}
        g.globalAlpha=1;
      }else if(fxMode==='wielkanoc'){
        // Abstrakcyjne wiosenne bokeh: rozmyte kola, luki swiatla,
        // platki i zlote iskierki. Bez pisanek i kwiatkow.
        var BK=['#6ee7b7','#fbbf24','#a78bfa','#2dd4bf'];
        function orbFx(x,y,r,col,a){var gr=g.createRadialGradient(x,y,0,x,y,r);
          gr.addColorStop(0,col);gr.addColorStop(1,'rgba(0,0,0,0)');
          g.globalAlpha=a;g.fillStyle=gr;g.beginPath();
          g.arc(x,y,r,0,6.283);g.fill();g.globalAlpha=1;}
        orbFx(w*0.06,h*0.05,h*0.55,'#6366f1',0.35);
        orbFx(w*0.97,h*0.95,h*0.55,'#10b981',0.32);
        orbFx(w*0.55,h*0.35,h*0.45,'#fbbf24',0.22);
        for(i=0;i<16;i++){p=fxParts[i];
          var bx=fxFrac(p.x+t*0.004*p.s)*w;
          var by=(0.08+0.84*fxFrac(p.y+Math.sin(t*0.25+p.p)*0.03))*h;
          orbFx(bx,by,h*(0.05+p.z*0.09),BK[i%4],0.16+(i%4)*0.05);}
        g.lineCap='round';
        for(i=0;i<3;i++){g.strokeStyle=BK[i%4];g.globalAlpha=0.20-i*0.05;
          g.lineWidth=h*(0.030-i*0.007);var rr=h*(0.55+i*0.22);
          g.beginPath();g.arc(w*0.02,h*0.5,rr,-1.08,1.08);g.stroke();
          g.beginPath();g.arc(w*0.98,h*0.5,rr,2.06,4.22);g.stroke();}
        g.globalAlpha=1;
        for(i=0;i<30;i++){p=fxParts[i];
          y=fxFrac(p.y+t*0.018*p.s);x=p.x+Math.sin(t*0.8+p.p)*0.018;
          var pr=4+p.z*5;g.save();g.translate(x*w,y*h);
          g.rotate(t*0.7*p.s+p.p);g.fillStyle=FXP[p.c];g.globalAlpha=0.6;
          g.beginPath();g.ellipse(0,0,pr,pr*0.45,0,0,6.283);g.fill();
          g.restore();}
        for(i=0;i<34;i++){p=fxParts[(i+30)%fxParts.length];
          y=fxFrac(p.y+t*0.03*p.s);
          var tw=0.5+0.5*Math.sin(t*3+p.p);
          g.fillStyle='#fde047';g.globalAlpha=0.28+tw*0.62;
          g.beginPath();g.arc(p.x*w,y*h,1.4+tw*1.8,0,6.283);g.fill();}
        g.globalAlpha=1;
      }else if(fxMode==='wakacje'){
        var sx=w*0.075,sy=h*0.13,sr=h*0.075;
        g.strokeStyle='#ffcd28';g.lineWidth=h*0.012;g.lineCap='round';
        g.globalAlpha=0.92;
        for(var k2=0;k2<12;k2++){var a2=k2*6.283/12+t*0.25;
          g.beginPath();
          g.moveTo(sx+Math.cos(a2)*sr*1.25,sy+Math.sin(a2)*sr*1.25);
          g.lineTo(sx+Math.cos(a2)*sr*1.75,sy+Math.sin(a2)*sr*1.75);g.stroke();}
        g.fillStyle='#ffcd28';g.beginPath();g.arc(sx,sy,sr,0,6.283);g.fill();
        g.fillStyle='#ffaa1e';g.beginPath();g.arc(sx,sy,sr*0.72,0,6.283);g.fill();
        for(var row=0;row<3;row++){
          g.strokeStyle='#46beeb';g.lineWidth=h*0.010;
          g.globalAlpha=0.47+row*0.18;g.beginPath();
          var baseY=h*(0.93+row*0.028);
          for(x=0;x<=w;x+=w/40){
            y=baseY+Math.sin(x/w*12.56+t*2.2+row*1.3)*h*0.012;
            if(x===0)g.moveTo(x,y);else g.lineTo(x,y);}
          g.stroke();}
        for(i=0;i<36;i++){p=fxParts[i];
          y=1-fxFrac(p.y+t*0.03*p.s);g.fillStyle='#a0e1ff';g.globalAlpha=0.5;
          g.beginPath();g.arc(p.x*w,y*h,2.5+p.z*3,0,6.283);g.fill();}
        g.globalAlpha=1;
      }else if(fxMode==='urodziny'){
        // Wielowarstwowe konfetti z glebia, bez balonow.
        function orbFx2(x,y,r,col,a){var gr=g.createRadialGradient(x,y,0,x,y,r);
          gr.addColorStop(0,col);gr.addColorStop(1,'rgba(0,0,0,0)');
          g.globalAlpha=a;g.fillStyle=gr;g.beginPath();
          g.arc(x,y,r,0,6.283);g.fill();g.globalAlpha=1;}
        orbFx2(w*0.05,h*0.02,h*0.55,'#6366f1',0.38);
        orbFx2(w*0.98,h*1.0,h*0.55,'#fbbf24',0.32);
        orbFx2(w*0.6,h*0.3,h*0.45,'#f472b6',0.24);
        for(var layer=0;layer<3;layer++){
          var count=layer===0?46:layer===1?40:26;
          var scale=layer===0?0.45:layer===1?0.8:1.35;
          var spd=layer===0?0.035:layer===1?0.065:0.105;
          var ba=layer===0?0.37:layer===1?0.65:0.9;
          g.filter=layer===0?'blur(2.5px)':'none';
          for(i=0;i<count;i++){p=fxParts[(i*3+layer*31)%fxParts.length];
            y=fxFrac(p.y+t*spd*p.s);x=p.x+Math.sin(t*1.6+p.p)*0.016;
            var size=(5+p.z*8)*scale;
            var shine=0.65+0.35*Math.sin(t*4+p.p*3);
            g.save();g.translate(x*w,y*h);g.rotate(t*2.8*p.s+p.p);
            g.fillStyle=FXC[p.c];g.globalAlpha=ba*shine;
            if(i%4===0){g.beginPath();g.arc(0,0,size*0.34,0,6.283);g.fill();}
            else g.fillRect(-size/2,-size/4,size,size/2);
            g.restore();}
        }
        g.filter='none';g.globalAlpha=1;
      }else if(fxMode==='wpadki'){
        // Wirujace znaki zapytania (7.2).
        g.textAlign='center';g.textBaseline='middle';
        for(i=0;i<42;i++){p=fxParts[(i*2)%fxParts.length];
          y=fxFrac(p.y+t*0.028*p.s);x=p.x+Math.sin(t*1.3+p.p)*0.02;
          var qsize=h*(0.035+p.z*0.05);
          g.font='900 '+qsize+'px system-ui,sans-serif';
          g.fillStyle=FXC[p.c];g.globalAlpha=0.28+(i%4)*0.14;
          g.save();g.translate(x*w,y*h);g.rotate(Math.sin(t*1.8+p.p)*0.49);
          g.fillText('?',0,0);g.restore();}
        g.globalAlpha=1;
      }else if(fxMode==='ankietowani'){
        var SPK=['#fde047','#a3e635','#38bdf8','#fb923c','#f8fafc'];
        for(i=0;i<46;i++){p=fxParts[i];
          y=fxFrac(p.y+t*0.045*p.s);x=p.x+Math.sin(t*1.4+p.p)*0.01;
          var sz=4+p.z*6;
          g.save();g.translate(x*w,y*h);g.rotate(t*1.8*p.s+p.p);
          g.fillStyle=SPK[i%5];g.globalAlpha=0.25+(i%5)*0.12;
          g.fillRect(-sz/2,-sz/4,sz,sz/2);g.restore();}
        g.globalAlpha=1;
      }
    }
  }
  requestAnimationFrame(fxFrame);
}

/* ================= warstwa przeglądarki (TV) ================= */
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function teamLabel(t) {
  if (!t) return '';
  return t.name || '';
}
var AVATAR_IMAGES ={"lis": "data:image/jpeg;base64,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", "zaba": "data:image/jpeg;base64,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", "jelen": "data:image/jpeg;base64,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", "sowa": "data:image/jpeg;base64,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", "zajac": "data:image/jpeg;base64,/9j//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgGBgcGBwgICAgICAkJCQoKCgkJCQkKCgoKCgoMDAwKCgoKCgoKDAwMDA0ODQ0NDA0ODg8PDxISEREVFRUZGR//xACiAAACAwEBAQAAAAAAAAAAAAADAgQBAAUGBwEAAwEBAQAAAAAAAAAAAAAAAQIAAwQFEAACAQMDAgQDBgUDAgMIAwEBAhEAAyESBDFBUSITYQVxMoGRoUJSFLHBI/AzYgZy0eGCFUNTwpI0JJPxotJkc7IWEQACAgEDAwMEAgIBBQEAAAABABECITESA0FRYSJxgQQyoZETwUKx0TMFI2JS4f/AABEIAWgBaAMBIgACEQADEQD/2gAMAwEAAhEDEQA/APhlWDSVYrJl6uqq6mbq+KwqzQS1Naao1VTLCmFJTigWWq4qqahLOg1dWM1cUJZU0hNOaUiiCyOrptNaKMs4Vc1VaizdXNaK0VM1NXVRVipDorRTCmiqUI4qjRDSmihE1DJorUBqZlSa1VVVJWmrkUtaihaa00tXQSFxWpaupK01U1q1BnTWzS1qLLA1c0lNQZutVVdTI6wqqugy4phSVYqSvWqqxoM6tVVdTNimFKKYVMvV0oq6UhlhV1QNaaVlq0VhTVJV01WmixW01S0IdNYCiGFEswUdzgUtm5t776EvKrcDzfArfB8rnpqimAsRMIcBVwKI9trbFXUqw5BEEfSlihLQjirApqqjKHRTUtPQLKGkNFNLoLGAJNMCiEDUJqe5esqxUvJGJQSv/vYn6UrDqCCDwR1rSC0ITVU5FIakurVq1TN1qqtUy1MKSiCpnVUU0VemghGcVVEKzVaapS0KatFXUytamqoqZFWrVdTNimFUBTqKCVgKo09IaWWaqxVVqLLVq1aplqYUk061FLcVqacUsVmhcU1IKcVFIXFPFIKelWTbT21fc73lMCQltrkDGQQuftqJ7j7H+khobSefSvQ/6ZTVutwfy7S4fj4kxU3fIm4s9tQx1j0nOJ6citeGSdcNbFRjq+f9tvpv7R2O7ZfMtpO13R+fT/6Tn8SDscqMio92w9l2tuIZTB6/YeoPIPUUtjbmz7hZQgldcGASRPPGa6/uO3PiXSddgeE48djoe5Kf/wCfhQ5awZ7pHrr5H5DxYqooxFDIpZc4VAq6wq6paHKhuMFUST/U0u/dE/8AlbRGgaWvXsguY/tieFnp15NdL2vZndX9AJCope8Qf/dtyM+rVzjY/V7254Yt+YQB36VpQZW2wJS+z+ypvnLskIO+B8PWl962Fv2/deTbEDy0cjoC/b7K9RtAu3tKF1GfCqryT6Vxv9WiPdCIAjb2MDpKT/Gq015BkxBWx/Ge8h84RSGjkUMrTS5IjWpytVpNGWapafTVRUzhRRQgtFFSVxTgUopxSlDoqitNWoMj01oooFYrRZDFXFORVRRlLHirrVqDNiirQxTqamXNCNG5pClKEo6sVcVqZobq4rCrqTCtOKWM0QCgzqYCtFOKUhmoirFXVUsMuKIBSoKIKUhL2P8ATt4Wr+5WAS+0u6fikP8AsKJZ36HUNQKt3Jw3bIE+nWub7dcFrd2WOBrCknjS/hP71EDvt9zdtOzakuMkk4BUxmelacUjROCIL0HZDuFeTgyCvP8AQrs+8SLe13StqjSpB0+JTnt93USK8y14rdExzxXrbhTc+3T5RA0AlYDD4gY+Ip7k5/bV/wAfkPlt3aW3clJ8q4Ndv/afw/FT4ajETXQGm5trtomWs/zbZiMeHWI5EjOe1QKxsIKCFdNMsIC5/D8vWXPyg+nU/CrAojL5t6zt06Ms45c5b7sD60aCT7IAfU+x7X9J7XdutBNxM6vUdZ7nmuBttFpm+UZPoPuivT+6Ouz9s8sxlQIB6nrXjVuYJJ4M5p+OTn5dbgCp/T0//ENNxRqJGoKBMZkYgZ/hUL/Ured7tu2/K4t//TRVj6Gar2VTvfdrEyUtMbrE/KLdlTcbHaFqHcZrzvcbJuOzn4uSf40L/dPhQn0R5YhWl0VJKUuircpDH8uavyjUpbdWUo7m2sErFbTUhkrC3TAohj6a2mpPl0hWqUwoBTVcVYWpoaq6bTSkUGhZRTkUNcUUGpIQsIpaOwmk01IhiVVNFVFFDqIopAKKtRZKi05QUqGnJpDMrsdxmlinYUtMh1atVxUzgKKFpUFHVcUCWR1YqyKsVSzVYVjWoMkU0QUFaIDQhklN76h/U2t2MpvbSXsdLg8F1T6h1n4GkBrqbO2nunt9/wBtaBuEZtzsmOCbkfzbGr/NRqUfmFGmLJeLuuEdeCOM4Ir1Xset/brgAYKVnxDBn8pHbqDXC9ptLdD7fcT83DcqTKmAcg/xrve2MdhtdztwS3lkwTEhTxBH8a0sMW8BIMfJeDcvNZ3bE6TpIHiPzLEEesjBoNxAGIHE4+HT7qrcEXrjyhBDZzyDn9qKEKqkmToX9utZ3HpDHJKKRbBY9P6FTPYRr3Kswli0AcnV3+yTUHcjwqOmrP2VM9jJG8Q+IIXUZweJnvHwoDHHYpoPUHp/6tv3B5ahXCqM6sDV2ArzsRtQWkG5+wr1/utu17lvTbY+Hb2tZ7AvhZ6YEtXm72yve6e4Wtns01F4RFXIC/maOAOSa0HT2TbPwUntVp9t7Vvt+ZXzyNhY9S/jvt3xaXR/31DArte+3LFttv7bs3D7X25DaFwYF7cN/fvjrBYaV9F9a5IWsrmSVCj01Wijha0UGhEFqmFG00jiimGPopgtNFEVaO6EQhZcULRNTSlCKURZMINFYLR9FbRVKIQ6aRlqSVpStEFoYvFWDTutIFzTISc1oqwJptBoJYGmr0mihKIqVEqoRbptFShbpCtLuYIRiiCq01YFFYKOKGaOVpNE0UFQCrijC0avy4qTCiUYGhERWmkKCsa1VVkRUGDVYCtRAKmVirBp4qtOamXWiW3a263EYo6MGVhyGGQaQCnAoTCX0O53ew9z2X6gWl2/udp7ZuFMJuEmC8fmGCYodsP52+BjU1q0Qek6iIrl7YRcWeCYPwOKm7Td+RdvNeadC+UygTqWC37gQa1rfcD7QiII95eT5TvvRt4UXLmV1HE6iJ9OK6u79uvWbaXjbZUPgMkGLiDxQR0PImoF02yx3bW7ZuMdSK/4E4XTbGW6t0E9amHfX9/YCLc1BngK8DU3YIkcDmTSmkgB0BmVX9n3F6wWAKHVy8KFUKTLSdX2AyKH/p7b3NxuFP5CZacSnOOTgiPjNGu3NztLZsbq+H1+WhnTpHVWV5W4JxMEwKJ7bt7+wueaoBs3XVWAki27YVi3OmcHr8RQvim2NU0HqB7PR3DC43uKAS73RZUREJbQY9S7H7KLufett7PsTsPbLVsbq7b0bvfD5x0a3Zbn0LcDpSgsm79wvMH/AJNovDhVhvLgEL/ujnxV5vTQ3kD4RYf7RhasLT6aYLSKwrpraaJFaKpSj00jCjxQ2FEMg0UZVrAZoqiq2iQFCuKHpqQwpKFShHoraKLFXFNLMcrS6KORNUFoyhiOlC0ZqcyUAoaO5BUVaaKIqU2mhLMTRTKINEK1apNRaHRihkVI0UNloBDH0yaItunRKMqUZWDGdKVUzUl1zWVQKYMXLbxSsmakLxSstCxSw3ShlYqaUoDrQBQQjVasiaYCm00FUQWigU4WiKlFICPTS6aOUqgtBlQKIi1YSiqtKSkOWiKqXb2p8BiNWcuQPkHxHzdh8aWAASelSrtj9aNtc9u037e3tN5sHIuMZZmHOeKfiMGWIlCWK3WcKSGYMSwkwMQFEEgDgDHSl3Ht14qdxt3060UrBCIuoeNTAhS3Q+uapdyNwWS5K8AQTKz80RBmuxtbgtLb8KNYBDATnQqeN3UDTIwY6561obYkJqOhefZ2963LGyi8KfMgk3LaSX1HowP4e1T/AG/dmw1wt/Ms37bB7RHhKlYPOQRMoynBFG3G+tLcKgWzbwAVE+KZMEgNpYEZ6HGaTZe3X91dSxYUEsHX+YZOrk57D4c0lrgVy6VqZw8/ck2duF1XG84iLpOLlpOM9cnxeoqDFeo94bZbb2HZe3Xblv8AXbS+SAOdN0trSevQ/SvNxWW7dny3JXbb4RRTgU8VUVKBqKuK1api1FCYUekIohCECjJSRREFVmc1JRIpSKAZWqNXSk0ZQ6rFIKao2QWyKERRZobGlF5Q5UptNZTimppSx4miolKFoooyxaihlZotVVLI0SKLFamoEpQutKBRitLpoyzaU5WsozRoqlLHZajutTmWo7JQFmY6rRgk1glTEtYFNqiGLoqwKkNbpNFCUhHpraaLAq6EsjinFNFVQZ1B9rvptN4bybpbGtmVrK2mIYcfzW+WOojNHRS7ACOpMzEAT0zQL9oeft0CnN1dWkfNBk1pxjE/Ab/jL3937BbSwu4ALMx1cfWO46xQPa7epyknUVieBiTpA4+Pp1rob73RH2wXKmIOeImAfWoGxS9ZXzAPESDmFLdTBOf4UvOduKr8InNmeLfmEWyiDTcXC5IVTiMcNPPIr0tr22x7Xsf16P5d1T08WOIUHBImvP8Amul21e0aJOT39DGD3rse5bo772K/aVvGgLqoGfDB1AjoIgkwDxWFCLGwOvZ6bA12kadw+F9w222N1biNu7zsXLtukRYzwmnnNCFeht7Me6+3OU/vWENxe7dTbgdYmCa88K1B3B5ueu2/xhaqrVU1OYLqo4q6pqikl00ppaqqUN0UYoQNEGaBZaKphimqm4pQcsx2oZNFZTQopmcDV6qWqLULKrlqHNaaQnNABkqmmmhrVxTJTRWrE4pVM80dUuJ6U4ofWiVNDutMBSiiAUCxWAqtImnqqEtLgKMBQVaDRS4qlYFVuaEVFOTNVVKqgXNSkZaBW1RRFizIYg0FqwaazCrJZETTKaUnPE0RG7BR9J+8zQOGSIpbgH7Capho/DHqYmmJJGST9aHj+hQrZK+0aLuSE1BlDN0gSeOp4FRW1P7la1LIUluq4gxzxU+3b8zasq+Fw+sOccdoyaBtkd7hdxqZREsPvgfxrq/wr4EoGvu91NvtV2nn3pcKV1sckT+IkYIGM9q4/uXuOm4Mg+EaTOI6Zqds9+oDWbnittgjpFcD37a7XbMv6a86IWH8t1LBQTkoRkRzp4pKV35Xvba+p9l3du/tyl4hg7J5cnxedq8KgdZ/avR73aWLd0rPl2rqaHUOEBkQDqOo46Yrh/6Z2/s+2sLuEutuL357q6dHfSv4an396+4uYYmcCFXofymSa5uav8d5Gr0/T2PJWDoxf9MgWPOUtb8BZSQC2BIPy8VwN/t02+7vKvy6iVAEABswBOBnFel2mx3N/ctEJa1lmchRqB5AiINcj38I2/uaSAV0pAGIURMzW1cV86uPPmOww8Uiew+sfvSFX7fZn9po1xGAmJHcZH3fxoQ5qcVlQtRjYGmlRoNGNwRQtKcMC4uk0Oj3TqoMZqAwq6irxQjinQ0CySkZqzUImlDJrY8yqvWAq6hQhcK8VetmEEzTkiNMtKFqF1ojClighoVoquDRAKohocKuaWrqaUjHFDohoTmKNUhZeaOKipUkNAqS2adaDM0ytUWTnFITW1TWYil2yg1lFcvaCByaIHxQvLE6jW1RRiMJTaqwaga6dTNBCelNXSk0AyQUzGhK1PNNoyN6ZKo1a4yfsoHKQmGR2Hf+uaa0hcnQIgSXOSBPPUD96DJNTNLbexac486+FMclVzEcmT06xVw1m3jqxZF3araQOlwlwAGYHw/7QTye8VBbcG0+lliRLR0XsT3NS7zKkanBeWZhkhBOFnif41z90TcwJjMmPxAcevNb2vlatBDZVWk22zHB+6uTvl31yB5aEKZmScfCiXFcMSoZZ4kifspRZukw91hyTnoKX+TblJ4zZ6vs1veHQuhUBOYavXWb222SAAi9fboMBQcYPecehxXiNs5tkRcaNQXnvxXZ2lx1e3qEhSy/RuQe8HNY3vutJ6PRxUNBHd9Rs3u3mHmHTPy3Ohzw3qOCDx6ii+++0bXcWXuqAl+0oJZcB1HMzjjxCfUTULb3T4VIHhPII5OFfn8Q8J9QK6+2b9ULiBgVI0rmPCeR9OozHSlFjMulqVtXa/Pbtl7RJzgxqXH29p9cHpQyyn51/wC5cH6j5T9x9a6O9tNsN1dsMDpRiq8MVBzHZkP5TgjIzUB1U5XH+Pb4en7VqC8BwYRlYyDI7j+I6Uhq8iqJpzVCJzSirelWh0QuwpcimNLSJXJ8NAfBo8UC4KFWVmmt01plWQwpJAbFMgjqvcXrQ4mjk6loCGTFGoZTTTjijNb6xQbg00ThILmHWkzRJlaSlUle7c8X0oLNNK5ljVA0e626JZNm1Iq3lae1dBGKW600gJlIyoDTigDmig1WROVi0VXmTVNQtWaaq04ZEyKGTVhvDQmao6qykoimgBqdWpSxZOqkZqQNVMaXqmUyGTUgLUfb1LkU8SGRsnWh9aNqoZ5pAUhdIGT9P4mp1yww263brnJBRVMaLWQpXrqfOe3xrnmB4mWVXkdPhPxro3b6pd8wy2u3agdgigKgP2/bW/CIqT3bqxVbwN5qhfESpJxk4B4yvT41Du6n1aAAFMk5BM/hXv8AGOtdG9vLd4ArbUOrQT4QikfhQkQdPLHOaFctWwzfzAzlNTHosjp6/ZQsXWoeUqm6ut/AoJBLP25g/wBRTBGkEfzE0jSxwYngkHM+tSWVETQyP5XQLnn4/f3NVtDbVdLXXt2+A0alXJw55We9IXQBpfbWd3/mHUBqHGkOMx9K62w3LXLltrtk4UK4GBzzmPjSWLSBxJRwxcoRJnHP2GpJuqtw2riqbb2XYaTkMgzqAEeLgHpxSHLpUQz9p5Ta2E+Lw6efhHTB4qfsD5b2wQivqkA5n4EDkdIrk2iNvYtoCum+3l55B5HPNS9oQjhTcYFIMEGDJgjsCMH+NJo6Jv8AVVlS9jci3h7em5pg/KcODyQAfpXln8LFeY/bofqK9f8A6jRk9tW7Ol0ujIPMrk/UQTXjXYXVDcMuGA4g8MOwnBHTpitAcB4vqht5PfKO56UKaITNDIzTfyFw3KmsBVwasKaBvLEyrVUcbdjmhOhUwaYBIWFCdc06UQpNCIKWMUoZUipQXNEeyCtNCGFqhTRLFr8VJdTSPrUmyQEFDTRBwmCyKh7hCKlLcg1V0B6iSUjRgoKfTRNEVqEoYLiqg4xRX4rG+biokDwdfSmGiIlkCwLKK7N83SlYgnFJqLc1dKSFq4KjCKtGmrYTVARQwqfuWagmjHik01VKSsomhuhWiqwFZ2BpoQgUGiARTKJpytKU7lVNMaoJVGaUhK6XNJo3mYqIAZowU02gaUyPRFGo1GGDU7Yo9y94AJTJn1wMdTVWu6wj5SGt0J29tFU6dOpicS78QOeBUuz/AD9tZZrYbSpQICdRjGokDH8BQvcARdtW51MxQdc86iY6DNbzXtW7wUfJdJCjpI5+v2V0nAwtXVI9gX7qCLSi3EWrY8IUdDHOfgDUb9JcY3QoCzl3/DbWeB/keTUiwxtoByfmeMZiYnrH2CjLbO80K7aEDFgvEsBy3UgdSfgKwJd6iQ89d6oBR0KoigBm6duPxHmKL5dvQbpUKGRBMfMWGSV9OfvqS21U6VA5DMO5kGD/AO1SLeu2rdo3dqjJbYLcbJZVAALR957TS4X0Ws7VLd3UTqtszETB0YE6ewIjFT7ttNV4xhLMSo4DPMgdeBJoNtQLQtXND69TIF48uZBHU4x9KL7hsLty0hslv5MAgHLqQCZ76e3WlOq1dFH0MdvlSWtjUTxrHysPQ8HqK6Gyu2zetnJZ1GG7flafDIOAwwwqANtd8tBIuSoZJWJE+JQe8ZFH2rariKSWtIcc+Fh8wbqPUfWluvx5L1/dLb3tnubfls1tV1oF58InHUeGRFeCVh+EyP3FfRNx4drdMHR5bMpVjPy9Ov3188ux5hjVk+mfX6/CoZDzfXV9VT4VJqyOtVpoiZxR0eQhpBRCuRFUog05MUhJqronkRUO8dTVZMilArccgNQuDhRVzUjT4aGOaIWAFLazEoiM1cmIrSDVYNQudFd7G3PSh3NUJpPJzUm/bJFCiI9K00AlaV4ogbFCkzNWaQ2gwklY5pYqlNPjvUzBPEUgEU4zWvYcD0ohAwF0yKvii2bQK0G4MwKWfUkhaZplE01uy0TTADpVYMdULLS0ZsmKERFENZDc5pFYzRXFDRfFThFU6A6SegwfrUu2nmW8CWBJP+0DP2UNbU0drZ26CCD5injkD8ppThEZaVARQrqVKtdqS7boLDDGROKPApFFMQaYwWIlor1robCQr3A2lFlT3Z2E5bsMkxUJYkBupjjEmpty7NsWhbZAh1Ocae8D8zHr0puARJYIUYm8bjEE25QTiS34oniIAHFGSQbqQCSRJ9e/0qDsJv3rmo6R5guFD1VFJA+2J71JLtbuG4Ygwig8CczT2LpUZc9xtRiPBye09J+NCd/M1LbLNqhC2r5oy2nsCcYziaBub3h0KpbXJ+InJp9s2kC4UAIDGOy/hVRwPU9ayPd1r2em94hMlAQdOrVgGBGnrC4FEtX792+9u+P/AJe4hQkCNT6Ao09YPWodqy+4VrrGH0KVUfhBfGO1F3j3Tt7ZVdBaGKDJ8RAn6EGPSl6unRm2UFvy7hkG2VYjsBOPTWrEjoTU/bbgIwtsZW5rYueVZV1D6RII+FcjcP5lzUCfHbtkHtpxnuOh+NS72lfLVh84W20cqHEkn6RH30CU1elqF+1cRCou2WJSOGXBMekHI6VFtHTedAdJ8wMehCvkcdVbUD6RQNnaO03VwsW6yROllPMjOYyetdR7O2vIt204YDwmCJGcT39D2rO5dqBn3B5tgbbqUMMDpkkGRPQ18/u2mW4Q4hpMxxPf68173aDTeuFpK21kepIwPSvGX3VndojPAPE+mYn0xNGmQXm+t/x+WKwEClQeKrYhuKwxTWgB4rWXPNK7U2qKDcOaBHpDlulPbAIpmWKBbbSD6Vf6kNihGMLzjCr4q8ssViuqnSFU0aiU2t6USjkVj4TVA+I+tK7DvTDBVkQCuboIoBma0SaIANNaZtC0yAr0pDcp1Bio12s74sxMGUuTxW8VLt5IqRFWVpY9pYOaY2vMJIozIvhYHBGaq2/IFGDLdkK3vLOmkHzietZk1OSaogyD2o2gNe2j0xcUW6i24KfEk/fSB5SO9YDRAqscIOkpNGZpHiKJqxS6C3FDRI0Y7ITxRLdnM1Mt2AVpWHlgntR0VC1sU7oCvHWibpIuWytjyA9pH06tQafxqegbtQixVoPaaFrJjVyiGqSyStRdWZqUrSlIDKsliFIY0S2g61h81OSBTBaWJvoF1FWCVRn0fmyABRrxP8q05MMuenxj49KjuztcDlQ1s3Pn1ehGOw4ojBmXVzog6eR8K6QIqPZcMWzf03iQdILqGxELxAPaKm7xsTj0kcVCv2gIABJOY6aiJB+lU95mQeZzAx2MUli6gKF7t8hEzOPp1A+NT9vaFsuJNwsDMcT27ATjvUL21Q5dsgyQfh2Fd2zthEJiRJPQDqZ6ntWdi6VHVFaLW1a4TpJTSRj8JMBRzxEegJqM9y552p2MrgkZGOIE8R6TU6ztRcC8xqcajz8Z/f0xRL1hYttbMGQlwRh4z16jBHWhqnRBZuKbCXHBbK22IzpJMav9rA/bR9w7+WCArNb6TGq2p0rnlTyJPal2Vs23u2SBoKuRBmQMgieoM022tPedXbqmlunyk5jvmgQsCl2/uDtu7e4hxZJVLlpvmRlkkn1z9grr2bQHnBUUpcDN4f8Aj9j0NRRsgqq4UEXANSjA1KTJB6EHvXZ21seTC8BZU/itsMFT6ERWXJLvxwxdhdYpdJyGWPFIlFXkHvNeM3Q03GCmVkx6AmdJ7f1Fe0a6bO0vErEAqNPdj0/4rw9+7OOMmR6+nUfDpR48VeT/ALjYTUIdekzRg+oTUaC1GVdK80YPI8G0ltrhFKJJpQwY5qUvlqsk00HRtkKaDpaoYlWzXSFxSGqBdA1GnFRBW2+kpbV7oaZ7lRkHiFdK1tVuoR10mKWoOigqdGFaVrrY6VV9DbcA0fbHyCwNZrltnD3AGAOnSZjSfxSDyKMT7prUnCO3BU0Jyy5FKLmgkdATTq4eju6J+3C9ppTNR7o5p9WkwKq8hJHrS6nK8ekz0R2rmlTTfqaEyxikitEspG1IQOKJbQIJ70u1QICD1okiksYwEE/hvSW6UjKFFEVoBihGWGagMZQIKNe9GPANUtkFcUdrei1JoEyfCd04QhhVpf8AKk+lIBq4pGUihaxweyp6M+1f8PxpH/mhx/iSfgKjWpgCiXH8oR+YFZ+NGd2EzBhlWrhZQ7SYEAnoOgFDuvqdo6IaCxa4B2GAKfbeF89ZB+ooYMCViegyj8zvUu0/hq71iz5Oscio9m6pEDmo0PGqRCc84pGyGXuIA7/D+PpTU+2QXjBHBJdiphUjiR1biKfjG+4/ZaoVayoCHTcCOAoQwAxURqXqB6nnpWty7MFAClR4fUc1Ju64O38vMahc6KR+EDJwImoiNpJeTqnoANM4JA6zXQS6gO3CknVpgII+kftXLvo9wORjtXccq4AEEN17wc0G9tx29axuYLvUSHn+2XPKB1ESzdelddbq60Bb5iBj8umf+v1rh7pPLYRgSB9tEu7sg2jxD/N27UCN0FIwCH1tnToKLHh/app2ds6CACpGsfGMg15b2TdXbjsrPqhis/A/xEV7Pagtba2Rx4we2PEPqB91aVHhzsS83cbMpuAV40jp3Hf14rpWNisJwJn6nr/1rW4u3GnpH/49PrRry+TpOrSEbJ7Ylvuo7BqjeXm3vM224fbsAUdC6kcho5/7gPtrqe3kKNLHDLPr41xnsf3ryx99bcXn3RAhoFtc4U/hPqNJr0Hs4a4oLGZ+4ciuXmIEvZwAkD8sj3iylv25gxjWewjPGqek9elfOb6sHOIz6/xr6d7+gGyQGJg4LadSxkAnBMZg89K+bXECsYmP6+6qo9Il4/rjPIxdWisbhIp7qE8UKD2phcVcAXZ6Vba4irRSau62khacWlWcprNp3gdxWvbc24JprN4pBAmk3G68wxxQ2gzlLRAUU+23TW2UzwayJ5qVHa2bZjpQg69kdcMi44ZmjvQpmRVO2lJoNu7qNBHVu8hInuaqwrCZqSAr+Gef36UkeXzTZ7NOQxS5Vs1PsurxORUFlDXQDgGim01poEweKoOvZc2sl3FoCSuRUXS1S1RisGt5fwq18Nk6I9RBHpTtBGKGsE0a0qMrZyv30oqbSWFSalW3iaZn4FITLCiuigAzROmP0jbiEIcq3NFZ2uW4Gaj3VHKmibRyOaxJM6x4RjR6G126vZnhh0qLft+IgUVrwscHkZpUuC42RT2O0VnTqghHaXTg4Na54mHYCfrR30XMD5qiF2QkETTV2ajI7piY9mTbtkrNU6aWTEeIVGS9dQxmKl7u8p8vTOI5FC9QATpEMKkBdLbXLRU1FXb+Uxpk3NxSQO9Z7xPNLTNTXJ92ElLrjip+w3K29SKAXCB2jqznA+gEmubbQsJBqRZPlsMYYAA99RABb/aI/atvpOp+FwC9W7cGGAU3H5PMDqR3/wCa5e4sFHLwRPc8esV0rbqozDdoHQUK5ba7qYiSeFPT+utaWMF2rkMW0tsGcQvOck8hftyaLeVmXUQZNQULDcCziE8cAQv9dc127IF2J9I7UB6sLE7MvmtypZnVxHUfTFRVs3MIRqBOPjzz0ivT7/Y61lRk1yEUpcKYBkZPTBFQrtwW37oLK9nsizdc5h//AGTXp/PNpJJ5SPurg7Rk/lwPmIA4weI9fX410r4NxVXp/GriP3Ds3MPtPQsyxulgfEH6n/rXD9/94vXtyNnbbIUNjq/iJn4iKOwZDiTBFcwbV7u+uXiDqjHpJije8VKvHWbBLsdgx2hHDMVUT25x6zX0D2XZeXaSRBWPriK4Gxs22ubOyBIL+MfWc/eR6GvXXrio/loInHwrmNdwBPd7RYVwOzzP9VWhufbtaSGsNK4nHZgOZ6djXza6H6cDjPE9K+ne8nyvatycElRjpM183uXQTjk8g8j/AJ+NEeoZOjw/XCLiOzGVo5qpE1IeyjLjBNRTYuWmzEUlzt6h5hOobFzQ4AWZNa/YLtMdaM9sfy9KkmM1HN+4zxBpxa2O0JscV90ygIM1FvLrbFStJccE6cmpDbW1eVTaaHjxKf4Up5P/AJ7otXbmdWPtrmhYNNuXBXFMNq4melDCgc1qDFZagJLEIOiD1o222tsrLOFxPrRbullwsGktWmboaq2A8+FrABjERcw0Z8M9alPt2cB+D1+P/WgpZPmsG/DUn9QEBXkcUw2jVBCJkFwAkQwMGm1toi4qhtZ0EfkHf1oXmFScdZom5iEYdxQJ3TC2vvDTyFn7qHr9DRNXgM9KD5qUSNM9HLIbs2/MPpNGYJbOlR1mag277AMsEEmpKhlWGGayJNRicOgtlHuXIOKfaBty3lswAjk1Qsl2DHgHIpjZ8vzCucYApuO9b2AMSFgXC2qMyapg0QKdJ0DNCSy1xVHyt+9S7LeSPFhh94obBu3dJcyRu8sO8jtAOGUTRbLQQDxpJB/h9K16+rOYGaLa27eWSYMDA+NGJmsYdIBMMNb5W5k8GpSozOdU4Ab6UEWQzGRFSWuPZvaRmUUCfUUammQPwxiowhFyJbTwakC4m4Hi8JFa5Z0kdjE/Go7MVZsdKWx1kJwTnCQqttmbmTSnx+k1dlLzzAkRSlSpz04Aq3EkYFQVNxBwkQ+QrCZnAHx6fWpLN5Srr0koZMdwox8ASa57Bz42x4lIn0M1Jtsu5uXOpCzEwJLcn6Vt9NmtsR6kixL0LTyFaeBx8BMGmuPcBUcajnv4u/aoVsFG1FvCOROB3/hFS1svekgEz/x1o8jvxsS8+i7gZbr/AI+v710Pb7hvL9cBTnHJNc/e2mQR6fZQfa922yKqRq1CPtNLQwV7jD6nDyOdOPrXG9z2mgM4GZHHOCD99dLZvqUkc6s0a8q3rZMZUgx3jp9a2sJHlxqYMPD9uuLqhwQs6hAmOB9JHNd/eW3S3bvACHxP+a//ALDNcJfLtvdWBoICg8adX/B4+2vU7K8N/wC239qyfzbardRupNvn6sDB6Emsbekiw9i7j1VNT7hgW7BvGYoKWlO4W2gEuxyZ/BnHw5mupZ0rt7jiJVGI+PSuWHa0+TDwuiIGAc5P5utG4lXj1l63tdjTvAWIYoCF0znQpzB7/wAKmJuWubjJHPM8ieoPB+6uT7VufNsNcR2xbOZkiT06yB3zUna2W3ALhiX/AHFYXtiOz1UrkFmf6lYpsHCZdgI+3IIrwKqHcYz27V6T/Ue6uLt7VvUdfJ7wpifp1rzotXEKsGDM2QBS1IiuJeH68/8AmI7ANFYvBCMGhsrO2gcg5NMLtzzvGkEHrRXYBWI5Y5jpVbiyTaoAmRDhxkEWHZtL36ckQGxzQE0sSxESa1o6AWYyPWlnWp456U1LYEY8FidGVs7wsXmPl+bqUjRyD8fSnn9QXYhLb5hUEAegqPas6zGtlKoxkHB7Ci27+22+3OoM17gRTGNMaSg6BCu5e02m4Ayzmq3V21ccG0IUDM96W6A5IPJ+41W6s3NK230q5TwsOGHY+tZeugNennLAdQsLiGwXxzUdN+yXRHy9qXbqyWntspkEc0F7LXCSsahMr8KYn11NeldWNiWS98qfMARjqGpG/EpOdPrFXdRLUasluAO1QbLs8awQZj41KvO6gIomPxHoKcHcLbo3Dq28xHZkrb85UUFVaCPF17Z7jik3KWwELyG4hfTk0C3MhtbE8egmjWF8zNx0lXIIPKn19KT1DB1hhYX/AG0FLwQJt9ehpvKsfkah+cyG4hx+U9D8KTzbncU1dtRBweqDDFe8WJuMo+neibW75gfU2eRNOdu6+MNblT4rUyY71a+VMJaE9TNNYganPVawCpuFYK5zmjIrMLja8Tj0qL54FzSFVTz6QKr9SzKxjBM4paUEk9hr7prUshdwVMNB7Gt+tWzbfzLeu4cKfjVbXapuQ/8AMCuOFqO1trtwKQcNH1FQFgQZnx4U1tEaM8qsCVjVkN9KVNwPFoOrQQD6Uq338sKEJKkyp5EipgFvb7aFsj+YobV+YzRqJPaAsLRbLHyc6YP3VV46pOQcD7FFGtSxcOQZMhR0joKWw6bnzlZdJliJ6cD+FLYbSSNP7RUzIXsXz5LAw2mOaBcHmMfhgUO1q1XrYz4RHxmnNpkGnOu3lvgaWbk647LdWbb3Iti2LfUCfjFAfUDqOCTIqPavApBEQOe5qQrW7yeNtMcT3onfY4JjxoCgV1PhS5ruF4EkISPjSe2pNq7dJ8WASegQEkdpkj7KLq8vzG1KNIGJ5+FRrJdBpTxeZeJYcfMO3w610fTSNwmVh2Xv3x4eitGJ7d/Wa7/s25W4pM8gD4AV5lgjI0SSmqfSakezbpl3QsjjSCPtE/fT37u1Oz6T3DbI6mOefuryPmFLrA8owj6mK95pVk+leL9y22jfXNOFYT8etZ3EZdKGcPe9r3CtZdu0iusgRrfh/HFeS2TaEa2SRJBH2H967m0d4UKZgg01LyIUvSDLzvcLZXAgeNceitBNdX2K9cV0DD5TBhoIDAAx3zE81y/drpt7rSF1LqEwJM4aO0z9gontl5w6OuVDkwTnS+nDdiCPpS30K/EfUHrb28tpbVlSZuXHxMEi2Jz9YmubuA11sYIYgGe0R8QZJqP7sLye6Arqk2ibaxnxHxk9MADPWh/qby6U0y8OBPBzj4HggigTNa+ywEWI8ve2mlNgwVdLPuIYjGdMgj689K9D7RaFpGuXMafmPaOtcj2/bWzsnVZdhuLLIY+UFCGRxzIyK7fu121Y2w2uvRdvICOk6fmX0JHFY7d0u87Hx/v9wXb4J6oSvaGYmuXt90lhtYg+XEKf2p/eL1u7umAfCaUIB4gVCARg1wfKnTqfWjIofw+bz3NuSx8p93ee7e1GFZs4odk62Ifp99Iz2jpbM9B1pnt3Z1YULRN7EkTjooPSSYcV8wlTIGfuq2tKqKls85LVH8/VLN4dDhh/kJhh9hojt4D8T9lZnGAAqc+ElrzRcxLAYxT22t2/nBLzCj170FWKAqhAPc8TQjeQDxnV3jmfjR2gkHd/+NOSmexeLNcdgUBkwcx8KkXtzYayCzFvLAC989KgHdBxNsGOqnmowDXrlotxrJgegrbAxqIzLZjL1L241WbbqABqy/w71E1CWvK2rVIEcVJ2yKdqXQhmDFTbPaeQOtRbjGyy2wvzGTjGe1AjrBE16aNouBZ8oXJ1XB+DtWuXCUVhbKh/DPc1H3LFHYBYEAzHX/rT/qnNnTpDIDqA/Ep7/A0lRWwGMR+UCV7tt7aqT4epFWLkgXUjUcGeNa4z/uWDUcbgXHJu6tGIE54p106XW2cNEH/IZAPqRNRqSkfpGb5uOHueIZGkYgg9hT+dZ/8ATuffSIr2rwLAwvjno05BBHY1N/Xn83305qff3VIDzPbf5okuqTqEseaNdVbGgLdDeZiezdqipaXyw1qTFyY6fbRnZbSqjjVqBJMSAfQ09qi0mPfu6n9rC27K+tcqMRyRSWw4WFUn4ijStxBctvqEQe4McGm29t7lxEByT1NKafo5cjzEE+nHRCUv7c2r6ggBtL/AdfsqVcust4KrDQ8XB6EipNsXEV5SUgkCZB+IqJatbfc6yS9k5KjJA9O/NEnZHTpl1NqnII0yybtq5Y8u7dBhoz6HvHTtWeEItG6fLXKz/lmAe1AXccJcDBXXSSSeDxA+NBd2B0v8yAL/ALuxHxFZ2BEx1QTPRnj52vzMDAiIbgUREtM7Q4DFjGYLQBI+2uWt5wATjxczOO0VJW+qba5rtq/mO2TmM8gURkxbAPX2SQB9ucMnb3FW6jkfjaPWOKk32S/rvaCo0+Mj7p+tcsSttTq1AEaR+MD4nnHf7aZdwLjXEtuSLqsI5jtqHSTRqQJ2jdlETnwltgLsdblRqB0n/awoe5xfCGNI8QYHBx+9LbuuNqlqDBLBwwHVvwjmaBubU3iENwt8zT0jqBxRrx6kg1yfljbTq51d1R3MHUZHw4P1FTfb1DpdukS5YBSenPH0qKu6S8qjT4gB5hOBPYR3HWp21I8WkgKOPXFacOLn2SD+XnbgrZZlB+dD9i9vrFJ7fdK+4IZzBHpmP/vQd5HmAZJDHnsav20tcv2Gj/zWH3U9tC611foNl4tZ7GfjiB+1cX3SxN0OBwSP2rpXD5O3UTwQfjGaBC3mCnJiftMUvIJoB1X4zFyS81NtpddQ5A8XY12Nrb8tZOCP2qYdqrIpgE8N/XpTLtot55UxnqvWgOI1TblFny3uly5Zus4HiG5XPQBxhj/Ci7bcWh5tmNBCWwrTB8Q5B6nqaL7xsTdYvaOpdI8xAfykRHrFRUu2b+62yKhXJVmPbQYB/cetCw6NQxl6Pu8Lc2RJ1aHNkXQNOu29vUJHTIyKddCXlKkPphwGH+JVgPumuh/qLbbT/wAM2t9XB0bm0rx0I1j6YZh9BQ722s2bm18lzcV7VwGQDGpVg4/K01kZrX2dwd1vd7H+mEFyxcvMQBcYXCD+HROn/wDGonuV9PdPdrjW/wDylIXxSpKiQy+h+6a6PuW9s+2bCza28BrlpVXHJVRM/bXnbCeRtndvDcyQe8jHHQ8GjQaBFzqXz27C+fdbR+Z2E9/X0oAvW7aFbb62ZdWnTIjqJ9KkX7H603TOmVEn44Ab1nBoA2l7YqFKIQRpXQwY55Jim21rMnLwWmSWNbvK3iA8amRiZqUN5rIFwhDE+lJYsXLbLeVNShsl8D4AVL90sWnKPZtAWXyXHiMjm36EHp1FJfjFqxPnDZjz2QBH3ALJb83BELwaiPublx0DKQdUEAc9D+1SrN68tsIH8qz0K4JJ6SMk9D2qkuhbYK2yAHYAxJleTPr/ABojiqAJKCTbEMm95AbwxMD+X1P0qBcdVn+WApOI5PrUjbb5rK3N1atizdWUW6xDMSRONQjHpUMu26XUTpfVmfjn7aF9osCAAMT/AMq1EDusrpbhtEauh6Tg1V0DasNOfy/XqaPthb1sbqGOMENMcR0E0WEuMzJqKqSoYjgzMTVyclaHdrjICbESET/p0srcDv5h5bUMeip696Rr23REdHZpPj1ggz2WmbaWrrZ59DHi/wCDUGNv8943FXUVCYkRgkx0B+2mpzjkGJ6Y90gVOntlNc3DbjEMqt35+IqMGNu9bE5Hh/3Vd+75ZVQ5uIT4GTmOwH8Kcbb+ZaLKX8tCTOrxEN3GcgjijtqD23SxAGOq+4VC9saXgiTojwgfHtRfKu2bi3dvpazgHSCWaMyemqeI4pNshvkjhYPiJAkdQs+tEs+Ts/OuW71wqkKwBkMW/CScE44iiK4xghsJNzbJ81lceRe8fl/itE/3AoPScjpkVz/J235r32ipuzHn3jrBAYEgkDTOk6RE/L0P210P0I//AIn30psSdQEbQXlWrlt3bzT4QIS2MKMdIp71/Umg4VQAJ6E4+k0C/eTUW0AOOQgjnrHEnmhpuVY6CGKsew5+kfbRg8msgeE/d7Mr+YiAMq2lXClchvj3msTGnxKr84nH2c1TIQy62xyqpEnMASTEetLC3CCLZFxY4YgxnBj96OKybEwTog7ZkhK+7PzHOmIHSW5Mc1aKt1tTasnC/mnq0HA9KQF7jw0MVjQMtmDIZjMwenGaW7uFsaLqEuQw8UHDdFgKAIpj6zPToGqBMwI7N7u9pRCQpbT1nwQYiPWgLvTduK9xQ2kaQBjH8aO7Wt2Beuy0zqX5TgwABFCKLMW0gAEf5ff/AApDXXy0EmcDwyNVqzcUosQs+NldTJzEdPvob7oOmLigFj4UXMMZOIkAetRAitdS3GkDBz0AJJinm2+oqsaWKgcTBgE9ZphQHHytkdcprF03AQ3zBtK+HHxJPEDNN4FJXwGPErhgNSk5A4+U1CZrmorqYYPDCM8mD16URVZ1AufK3yuYx0kntRHHAkI092RYYgutwAaWkB5JIJ5Hx6UPzQSQAxYkkklgEU/gAEnOJmlcOotlstauH6IJI+wihXLhM6ZBfLHk/X4VDro24L6Srg6Y1Dj4V0dpeLMygrwIHSuVqRLaW2OtgZBE4DH5T8Oa1jdG1d8E6VBZp4A48R7xwBT0G2ysdknuJZGJC9s9cVL9n27HcbQNwfH9SJx8KHc3VneLDQCeB8eld/2Xa2PPN66wC2EUATA8X30eWBp1d+L1PU9yK29lcuT8qZ+0T/0rlez3rm43Ku3ykR9P6++u15f/AIim4tsWFtl0KoWZ1AiVYdu1cj2/a7va/wAx0VEQEBXZVaBiSOnfMUKmsZIWsDoAS+h298MrGeGYf9y/9KP5/wDLlvTPxNcbVcs23YwyQzakYMAZ6kTH1qtzv/L24/y/offTiwOmVdpGuGNd3CneMoaMxp6eh+B/epDe2Jd8aN5RIyYkEnrH/Fef2jO94PcMkNM9YmR+9eiTeKtrxNlT91LtFtUzDEfZNc21/aXt1IW8uoAN18YOT14FH2Vz9KVtq2oAhQ7/AJQeB29T1rk7j3Dzr+6S2Qxi2rHtBMN8Rip+x3CW/JVysXC8sfwqv4gOTnFZXpXMDLpx8hJy9b/Ul+3Yu7UOZAsBljjxHmvO3/eXvXCgDppj8ukknAOeCK9Lv7nt3um2s27puo22JA3IS3JtnJTx6VAGCCSY7VwL3t3sui4rXPcGIGrVaFtQdPMgr4jHP3UtZoMiG5a35Lemw2on3fti2XQ2G1dXW6D44xGkxpnNcu29yJS6dMj5ZOZyY5EDPrXotj7D7Tvdt5mzfcSBMPctXA0j55hRgYjFc/3H2W57RtXvav1Fq54LVy2pQIxIEXUyUdM9SD3pbers4X4b1EkT8qXN1YuPpFq82lRhzAJ/MfLEKnrT/rBthC2LIghmUtcbVBnUCWAMdMVBTasVD230sg+Y948SEGZBGfiaChUa/MbUuh/LJDaSRwIyfEwhR9askDRWtdudWdvr9veqym2lu550o4IHhdAQPDCxECYk9ah7ZL9hkUAfyrhLMxxpd8qRwVIiajC4SqqPmGkQOTj7TAowum42ljDEARBExMCTzzmKvUmc2IZe6axaCoQqgEsF1SJPHrEcTyKhlR80aVfnxA+LnjkA9K6F723cIoueVZuoQA2k6gDyJDaSPQ9IqLoFuGc+bByiAKqrOC0jPbw46zQ/9cA+f6UmeuqCwrXCRIthGDF2JVQvUE+vQV0hv7F22bRR7XzEaQNLQfm+PfrUIJd3CgOoVy2pLakBVjgdhPWftob7e9tbLLdtapIcXQ2rS5+ZfDwex4NQtX1VrBOkYyOpCBQWxOjKS+pDHmVI+B6UPcba01n+cFk5tlTBacsJ6R6iKiptrmbjsbeoxp8M+hYA4mj7jbBl02iSIHhuZmBHzjj0EUlaDitIsBETKJgwisbR7YTSGJS55ts4Bx9e2YODXQTKi4i6dflymonR4zqQGflJEj0gVEG4uMy2XVUCsFJ0ldSjwjHGk8k+lSXa2yq9rCPysiQykg8Y+BHIrTksRUkZ6yfPZbI1y73WyNw4bzVcHUVTQqaCsROkwQe5iSK513bLYtomo6ZLs5+g1AcwOB3OKlMWa9rCs4ZRqIHHAyMKM9fWrN4PNs2luwJKmBCSQuQQSBmPUmmF7XIyBQCfc+UjTJnyrtDuXc+XbOkFGLYgpqELrJ0nGcZmupqu/kT7V/5qDsWs2LVywGYOz64nVbjsuAQR1mpEf5Cn20tlztyWqYDw7Vp/m0GfkPig9ySO4FSNJKi0UznP4W/4+M0C5deACWIDSq9jM5MTiiLcLA6jDREtqKwB+HSDBoyXTKrlkBUAMjaQqpDBROcjIMyKjedoJTUwmFyRAPIEiZ9akF7OqJ0H4ws9YMU36QtdlCpB8YyTg9c9e9H09mMFBYF7VqICBYmSc9h4e/rTpfdrhKKJB+UcaTyRJ6cyakXQWRUZvNYQxA4AJyCRknrIwKD5SBtIFxNJ6HUC3MRMgRxyKvT0TtFcJbV8vJEGYlnB04PKiBM1rzPaUOpUktpcn1Ej4Fhj6UqYcuWaCNMSSAIwYjpyKOLhug8K5WCdIKsU4uAd4pDFTPkFQnsxk1sxc240qYkS5J64MRHfOKwEfIv4mLRzPEfZwBTpa8Vxz4lYeHsemIPxp7ZTU1uIDLAElYboZ+4mq1qi/wCPhO4A664QWbKI8NcORJYxC5/FAPA5HNXdQXCDB8sRxJmQYJCZHHECpB22gnklgQF7HuTgH7KyWBAEaSFCsQR4stz8AaJ5a6zPgNIzJa0ret6g2GtsjRMh0yGjnxL99R/1PlL5KLII8ZKg6v8AHIyvVoiT8KlbO09h4hWAZTGoZAMGRMcE1b21uW3RLNxjavOul2IVUfxTOSUBBiIwRQqYvYTiAUio/t55S1eDG2FV9MkA9fhQLqmwgtHlod2JAkx4V+C/vU+zt7jMomArA+XbAVMHqfmOO5o+4tbC7dZ7zyzNpVLU6cCACVgcdJin3iYmUVgTGXle322bdWYHyuJn4TNesXa7hbrkXEtrcAHBkQZ1E9vTrXGJ0QUtJZ0RAHJ5+Zz+2TUn/wAQuFCbjCQoKkGVMHIJ64x6GjIuvS5HR9Jubqym3W88m2seWdOOYBHfqaheyXr90XNvdAd7LFWBzKk9fp170Ta39qLyXPNDFLYOo/5AYA4gdai+27+xtvdtzumZVBSDkRr1ErjiAOaBqCdRDpXk93te0bO8u73du6QHTStlCAA1q4JTw/ijgk5JFcH/AFRbvbH9MXUoHN1GAB0i5aeOvUjNSv8A/oWHuD7kvbZAALREeEqcevhJOD6RUr/UO6te++3i6HS5p0XLgwIugMsgj86QDONQFZ/9O0gznIdDcXpYEZGh6vmrO8UoCBhRlgJy3eKtr93cKAphiwWMwW7A9G0yQDhuhnFIPbtG2RrV427rAkr4hCz8k8Ho0/SsNlubc3RpFoaTcOQzgHOoJ9oYCVMGmPMLaWDzkkjGoR+3Lp3W6R/CXPBBBCyDqzjgV37Y2Sw5GshIUTwOg9T/ABqJZRXcMCCDxPMevT4xihe4JbXdKtm6baldT6wdII6LpyJ+7msuL6mt7mpxYD4w1bvS3l39ZZdFAlUOkfCtsI3Ng9CSR05H/Brh3XvJeAtBgukcHwrzIJ5j1qVtbz2ATJtoMm4zBEk8r3PwANOYsR5H6XHNEPR9i1+3e6vtHfQr/wA606xpAflCOP8A717r/wAPTd+37nb2rlvTukKQcrb3AHhOfwvBB7GvlC7q4d612yDuNIhlXUrFOJUMF1BfTMV0tr/qLf7XcufEir5dxp+QtpBSF/ORgx2k0bUGuZ/26V5pxjPdhbll29y5aMrctsQyAsVLTE94xx2oLB92Ue7aLnzBJQhSWA4OkcEHtxxUs7x/dNzc3P6cM13U/lxzPEDEd6E4t+W9h0NlbjBmVrhR1YHkkr8vTqImkqQbECQRro4gAk6gaT5bQ2oAPl2y2BOlSD6T0HfrTbfb7p7JW6vlxLaWAKuQT4l0nw8DMzQbZsg6L1pRoMBg1u60iBICfN05ia71i/YvbPxvBtHQtyDqJIyGSB8dOcVfxbRYSe+T/pzi1dJlg+3+63NxZu7c6DKlWx/MiDj6c8TUFfrPWPvqRe2p3N6EuoLiKHVliHiZ0kHVj8rDFRjdUMsusmQ5UtjMQw6T+1JzVNtuuPwpakHqE6aZOu4S0E4AxAnDRM/Gifq18vU2lEUcMwUviCD1PeBQbNkabhDapEABtUT01daIm1uuq8QJjVGCfjxNHaBB2zHaEAndgse7c8tS9vSUcDS8T8eeKPtyL1s3G1LB0/KdJA7NwJqGhZrotXbTCDm0QRJ6Hov1BqQ925clFceXp0i2dRAiPp07VWAj1YnoVto9lfcNKi20AxqGfyn0656VBFxlWWAi1KHR4QF5AgfWa6VsJf27C9ZBAcANBhY4EzIpDZs2RpFvSvJUTme3x70wApx7dUmNNUC3rZOnVOpdSQzcN8IBIjgkCRnFMu5e9oTFuXYeMgEAZBMD7+O1Xfa1btKvleI4LKQSon5UEcZyeaHvNGDpUa1kAZxA+8xVtFgRB2+XSo1E4Um6r6rT+OQeAfDMQJBU6jR/1PuHp/8ATtf8VD2r3FJDR5TDTmQZ7j+oPWpUWv8AP7v+acRUQCMK7KsS5LXNLqUkHTyZfos/0au2igTcPlwZILT05nMRR7k3ArBgJ5XgMfvihwUC3IEgmRAj+vWgbekajMSg9Elu6NUjSxfratqSBMePUB8cA0Tebi3atax4tXhaAVBj0HE/DpS7bcvbuF9AUMDiFzqwcR1pXARp1hZxpnHp9ac9DnyFxlHa1o6PCqD4dM9AMR/GujctE+JQskeLHI7VCt20S4LmkuqjIkmSewJxXWLWHto9tjJ/CRxWZM5Ct9wgjLzryhAgQKjAHVpBJPHTpj1odx9xacJpA0wA06hx0npBqabHllrmhW6kk9KgXLqF9TEjpg0dw0IMqAg4WQqfLAMmA09CZOB1nqaLat3N1OuyqXCdK+GHbPIHy1GibgFskKqiJ5o13cO7WUBIaYnjnFJNZLsBTbrnt3Kd2e1GrQ6rJJJIbnIgDkGnYKqyNQN0nSTkY+/4RVHdjRpMN5TaWkcj+utJfdToj5FHBMnv8KMzkBy2jM4Klq2+pg6srHGQIHiwRGCCMHtTPqN/SAo8wouCdWoY1N6AY+HSmFyLcrCLJMjnPPrS2dUrcMueYkT9aBjdnTqsMCJRBH29xijnQTBn8oOY9CfuFOblu4VhNTSCdKjPIIwI+yjX0e9q1kj5cwMAdO1CWz5niW7otgcDwtqnM956RgUcTMwNA34CO5tU3J1P5hYnw24gflHIznrj0oS7IWptMw0XANMNxdkgiOhjGRn1qcFt2XAsXLuQJlj0yD6EHIiqul7jszPbuP1eQhBPMRiT1xTSYgH9MLTpJKBLNzT5V24YUeFAAJHfV/AdaGfb76gKVRg1xldWAU4AKwyk6XGfEDFTSS6iZMQMkHAEc/CksuS4A6mAhJlj/Ad6T+QyYixGrAGZnsw9lt0sBtwCWtqDIb5hcIOhWHHI5FT/AGHavuhcS7qW0qjSUIGsE5HqQRNG3O03CeJ0DIQDpBHTvmSfWo/gsXSEtXkZolUZSuODPzA005tuGrGb7tpOeoZd+1bsFmV2e0IGqMg/lYdDQ1vWdJi69ptYzJ0le0EQftzQkDXg0uNJJkHB9ZHeg3NpfsJbKl2tlhEnETz/ANazpAJ9PVSs1OuUu3L37qaLlu0XeJbFsZyD2qRurdq8rXl0+an8t4Y5Kz4o7H9qCdDWWCqRcR9U/mg/fNILr3LsshGNQKgwfSlNNSMWznwei9bQF2Crc4XSwU6TOfCIXqSKDevNaVGuXVDdZZxaADflXt24qVubPnMt1GI0hfAOwERUdhbvtoK6YnBGOOZ609ekjXJhO4HMZ6uANt2YOs9dBPzfnCTjGeINFYrC3AIOg6WVh4WmCwLGBz1zGKgbm4bMaQZnkYnEU1oyDFs+ZElda+Ieg6H7qNbWtbd06BpnSGRtXNi5ddbiE6MN5ZYajzHyie3IBpf1Ny8NL3QwJOWUB1xOBEcdqDuWW6gt+JVIkR4eeZ7Hvmo67aysAXSOgQFZZj/kSf2oivHJO0C3cj+01vYDaDCf+XGmyE1EDUziGI6Hso/jV7beW7du9trnjN0wqgHDwe3cxnvTNYu3LQDWwtsArpDBTP8AkxMv/UUtt7KyALfmgkK2SVkQTkQTGJ6VoD1OWAjUyxCbtu8fLc3IPzLMNIz4u8yD0qXdS9ugoAi4IxjxAfhkUVr902fFt7bgYAiAPsik2+53Fq5qdLax8qqI5EAz6VHaKmypuZITe3Wl83y7q6WX5ShbnsZkTR7yXRqtw7AzEYJH/Soe+Z2ClVJPOMfXFRbe5u3bZ0sVe2YkEzpNZ8d99ZEKbN+Zht3fbOQS/hHhDGSGOAKK123aS2xPJEgEkx1JPSoRt3L1x4m4R1Y8nvNLet3tufHOggGR4o+zFN/GLefdc1MZy9WxuFW6+piLREspbEHj7a1+7oKtalrRYKOoHfPpXLvF7hUkjxCSOsdJo9p7igICYGRpPX1FGIGWFeqS5dC3RoRrYQ/OW1ap6/0K15QoX8yYkcHODT3LKEzBlhle9DupcvCWULJgDsB2pCN0QYQAZMdW7ah4LmBP2UfybH/qH76F+ku6UkgEGRmMetX5N38y/bUKRrCIUhSo1E4aJHSetFtLKsDkdz1oB+R/9wqTY+U0hJ2JsfSiGjSQWbUO2BHatKxyY6GAf3FCPzN9ab/yRXRrWfC9Tgsf9SysZ/r6VN2+9BUqAK5dzmi7Tk1lYACRqrX7vln/AKh2MA4PPwpTs/1WoApbMeH/ACPrQ7fz1L2/9xfjV1Dpy0GuiCxt7u3/ALh4x3p7hdtEYAPJ71J3P8ajt8i/7hRgTLlDrJ8pyrrJfBPINOENpsrMHj0pW/uW/j/Gpe4/ut8BS39OnhtZQoxa88r4SvEYBoaMQytClhx+H6Ua3/dPwP7UFPm/7qPREqtda8f5hZckxOP+tSLSveS4dSaQvhJ5MVEufPUvaf8Aw5/7qNai1TKwzUg5Q7dChYuQ3YVd7b2r39tdDAEkZz9ascUWz/dP+ylpc/ybMRCoMTCm3aLcGqa7cDSxXHECtZ4PxNJuOvwrAE05TtxJaZErfrX3CjUpfRI1AnAp7K2rgFxjLHGZwRUbY/Jd+FF2/wAi/wD9jftXRJIMmVuPAl2luoJ8RmKlDdtdRLRIAQEAf80g4b4io9v+6PrQ4zj3VsOqUifExclRAC8UK1uxqbSCCO9HXg1zrf8Acf8A3VHqezV+3QPTuOPKXSTq60oYvaJgLnE8z3pG+VPhV/8Al/WgftHsVgBlRbCbi8rM5EYZZxUj9JaYq9vEKVJ70Db/ANx6nbb+19TQFia/DAsI7e15bG4NadRQ1tbJrQaxaHmgj+Yx7cQPSpFz/wCGvfE1C2P9n61puIqm39slytsgvrljODOf+PStpVgUBMHMwNU/Hmq3fzJV26WxKvKYbb+XbYtLKBheJNc+2+5vbjUFlOuMD0FdHc/2TUfY8N8a1B9MIHfqveXWq5Keorfo3tstxAAp+bufWmu/IPjU5/7C/AVlxiAY8rB5+lBbZVHjOJHY1kttaUIpLAdCJBn41SfMfjUhfmrWg3DK5scaMHd+ZqGBEduPsoW0JAZlhSCRPMj61J3n8DUXaf2n/wB1WoI7K9WUAF0szgz9s05uG4IMQOCKjXPlSir8tKPSZHXCft0Qvc0vGWj7Kvz/APGhXP7lamtr8MX/2Q==", "wilk": "data:image/jpeg;base64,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"};
var ANIMAL_AVATARS = ['lis','zaba','jelen','sowa','zajac','wilk'];
function avatarHtml(t, idx, cls) {
  if (!t || !t.avatar) return '';
  if (ANIMAL_AVATARS.indexOf(t.avatar) >= 0) {
    var src = (typeof window !== 'undefined' && AVATAR_IMAGES
        && AVATAR_IMAGES[t.avatar])
      || ('/avatars/' + t.avatar + '.jpg');
    return '<span class="avatar vid t' + (idx | 0) +
      (cls ? ' ' + cls : '') + '"><img src="' + src +
      '" alt=""></span>';
  }
  return '<span class="avatar t' + (idx | 0) + (cls ? ' ' + cls : '') +
    '">' + esc(t.avatar) + '</span>';
}
function teamHtml(t, idx) {
  if (!t) return '';
  return avatarHtml(t, idx) + '<div class="name">' + esc(teamLabel(t)) +
    '</div><div class="score">' + (t.score | 0) + '</div>';
}
function answersHtml(list) {
  var ah = '', max = 1;
  for (var j = 0; j < list.length; j++) {
    if (list[j] && list[j].points > max) max = list[j].points;
  }
  for (var i = 0; i < list.length; i++) {
    var a = list[i] || {};
    if (a.text) {
      ah += '<div class="ans"><span class="fill" style="width:' +
        Math.round(100 * (a.points | 0) / max) +
        '%"></span><span class="num">' + (i + 1) +
        '</span><span class="txt">' + esc(a.text) +
        '</span><span class="pts">' + (a.points | 0) + '</span></div>';
    } else {
      ah += '<div class="ans hidden"><span class="num">' + (i + 1) +
        '</span><span class="lock">🔒</span></div>';
    }
  }
  return ah;
}
/* Zapowiedz finalu wg kodu Bartka (7.0): bez gwiazdy, WIELKI
   nad ogromnym FINAŁ (gradient bialy->zolty->pomaranczowy,
   bounce scale 2.2->1, pulsujacy glow), zlote linie, pigulka,
   spadajace konfetti. Pasek wynikow rysuje topbar. */
var finalPickStatus = null;
function finalPickHtml(status, team, teamIdx) {
  var seed = 4242;
  function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }
  var confColors = ['#fbbf24', '#f97316', '#3b82f6', '#ec4899', '#a3e635', '#2dd4bf'];
  var conf = '';
  for (var j = 0; j < 44; j++) {
    conf += '<span style="left:' + (rnd() * 98).toFixed(1) + '%;top:-4vh;width:' +
      (0.9 + rnd() * 1.1).toFixed(2) + 'vh;height:' + (1.7 + rnd() * 1.8).toFixed(2) +
      'vh;background:' + confColors[j % confColors.length] +
      ';animation-duration:' + (4.5 + rnd() * 4).toFixed(2) +
      's;animation-delay:' + (rnd() * 5).toFixed(2) + 's"></span>';
  }
  return '<div class="confetti">' + conf + '</div>' +
    '<div class="eyebrow">WIELKI</div>' +
    '<div class="title"><span>FINAŁ</span></div>' +
    '<div class="rule left"></div><div class="ruleDot"></div><div class="rule right"></div>' +
    '<div class="pill">' + avatarHtml(team, teamIdx, 'sm') + ' ' +
    esc(status || '') + '</div>';
}
/* Ekran pojedynku na TV (7.3): etap 0 kto z kim, etap 1
   zwyciezca, dopiero etap 2 kolumny i pytanie. */
function duelInfoHtml(d, teams) {
  var duel = d.duel || {};
  var stage = duel.stage | 0;
  var winner = (typeof duel.winnerTeam === 'number') ? duel.winnerTeam : -1;
  var players = Array.isArray(duel.players) ? duel.players : ['', ''];
  var cards = '';
  for (var t = 0; t < 2; t++) {
    var isWin = stage >= 1 && winner === t;
    var isLose = stage >= 1 && winner >= 0 && winner !== t;
    cards += '<div class="card t' + t + (isWin ? ' win' : '') +
      (isLose ? ' lose' : '') + '"><div class="first">' +
      (isWin ? '⚡ PIERWSZY!' : '') + '</div>' +
      avatarHtml(teams[t], t, 'lg') +
      '<div class="pname">' + esc(players[t] || '') + '</div>' +
      '<div class="tname">' + esc(teamLabel(teams[t])) +
      '</div></div>';
    if (t === 0) cards += '<div class="vs">VS</div>';
  }
  var bottom = (stage >= 1 && winner >= 0)
    ? '⚡ Pierwszy: ' + esc(players[winner] || '') +
      ' — odpowiada jako pierwszy'
    : 'Kto pierwszy naciśnie swoją połowę na tablecie, odpowiada jako pierwszy';
  return '<div class="title"><span>POJEDYNEK</span></div>' +
    '<div class="cards">' + cards + '</div>' +
    '<div class="bottom' + (stage >= 1 ? ' win' : '') + '">' +
    bottom + '</div>';
}
/* The Floor (7.5): 4 graczy kazdy przeciw kazdemu, losowanie,
   pojedynek z obrazkiem hasla (ksztalty SVG, bez slowa). */
var FLOOR_COLORS=['#ec4899','#f59e0b','#10b981','#8b5cf6'];
var FLOOR_TINTS=['rgba(236,72,153,','rgba(245,158,11,','rgba(16,185,129,','rgba(139,92,246,'];
function floorPlayer(s,p){return (s.players||[])[p]||{name:'Gracz '+(p+1),avatar:'',cells:0,alive:true};}
function floorCount(s){return Math.max(2,Math.min(4,s.playerCount||(s.players||[]).length||4));}

function floorPlayersBar(s,highlight){
  var html='<div class="players">';
  for(var p=0;p<floorCount(s);p++){
    var pl=floorPlayer(s,p);
    html+='<div class="ppill'+(pl.alive?'':' out')+'" style="border-color:'+FLOOR_COLORS[p]+';background:'+FLOOR_TINTS[p]+(p===highlight?'.42)':'.24)')+(p===highlight?';box-shadow:0 0 3vh '+FLOOR_TINTS[p]+'.55)':'')+'">'
      +'<div class="av" style="box-shadow:inset 0 0 0 .45vh '+FLOOR_COLORS[p]+'">'+esc(pl.avatar||'')+'</div>'
      +'<div><div class="nm">'+esc(pl.name)+(pl.alive?'':' ✕')+'</div>'
      +'<div class="ct" style="color:'+FLOOR_COLORS[p]+'">'+(pl.cells||0)+' pól</div></div></div>';
  }
  return html+'</div>';
}
function floorStatusPill(s){
  if(!s.status) return '';
  var txt=esc(s.status);
  var names=[];
  for(var p=0;p<floorCount(s);p++) names.push([floorPlayer(s,p).name,p]);
  names.sort(function(a,b){return b[0].length-a[0].length;});
  names.forEach(function(n){
    if(!n[0]) return;
    txt=txt.split(esc(n[0])).join('<span style="color:'+FLOOR_COLORS[n[1]]+'">'+esc(n[0])+'</span>');
  });
  return '<div class="statuspill">'+txt+'</div>';
}
function floorGrid(s,cls){
  var cols=Math.max(1,s.cols||4),rows=Math.max(1,s.rows||1);
  var html='<div class="'+cls+'" style="grid-template-columns:repeat('+cols+',1fr);grid-template-rows:repeat('+rows+',1fr);width:'+(rows===1?'72vw':'46vw')+'">';
  (s.cells||[]).forEach(function(cell,i){
    var target=i===s.targetCell&&s.phase!=='CHOOSE'&&s.phase!=='DRAW';
    var owner=cell.owner||0;
    html+='<div class="cell o'+owner+((cell.attackable||target)?' atk':'')+'">'
      +'<div class="em">'+esc(cell.emoji||'')+'</div>'
      +'<div class="nm">'+esc(cell.name||'')+'</div></div>';
  });
  return html+'</div>';
}

/* Zdjecie hasla (hash pliku) + kafle mozaiki 8x6.
   Slowo hasla nigdy tu nie trafia przed zgadnieciem. */
/* Zdjecia sa podzielone na dwa pliki (limit uploadu GitHuba 25 MB);
   kazdy laczy swoja czesc do window.FLOOR_IMAGES przez Object.assign,
   wiec kolejnosc ladowania nie ma znaczenia. */
var FLOOR_IMAGE_FILES = ['floor-images.js', 'floor-images-2.js'];
var floorImagesLoading = false;
var floorImagesLoaded = 0;
var lastRenderState = null;
function ensureFloorImages(){
  if(floorImagesLoading) return;
  floorImagesLoading = true;
  FLOOR_IMAGE_FILES.forEach(function(file){
    var sc = document.createElement('script');
    sc.src = file;
    sc.onload = function(){
      floorImagesLoaded++;
      // Jesli pojedynek juz trwa, a zdjecie bylo z fallbacku
      // images/<hash>.webp, przerysuj tablice z data URI.
      if(lastRenderState) render(lastRenderState, true);
    };
    document.head.appendChild(sc);
  });
}
function floorPicHtml(d, prefix){
  if(!d.pic) return '';
  ensureFloorImages();
  var src = (window.FLOOR_IMAGES && window.FLOOR_IMAGES[d.pic])
    || (prefix + d.pic + '.webp');
  var out = '<div class="picwrap"><img src="' + src + '" alt="">';
  (d.tiles || []).forEach(function(t){
    var x = (t % 8) * 12.5, y = Math.floor(t / 8) * 16.6667;
    out += '<div class="tile" style="left:' + x + '%;top:'
      + y + '%"></div>';
  });
  return out + '</div>';
}
function renderFloor(s){
  var box=document.getElementById('floor');
  // #floor jest dzieckiem #main — #main musi zostac widoczne,
  // chowamy tylko pozostale sekcje tablicy Zgadnij odpowiedz.
  document.getElementById('main').style.display='block';
  document.getElementById('topbar').style.display='none';
  ['wait','question','answers','strikes','roundend','duelinfo',
   'finalpick','final','survey','status','timer'].forEach(function(id){
    var el=document.getElementById(id);
    if(el) el.style.display='none';
  });
  box.style.display='block';
  var phase=s.phase||'SETUP';
  if(phase==='SETUP'){
    box.innerHTML='<div style="text-align:center;color:#fff;padding-top:14vh">'
      +'<div style="font-size:9vh;font-weight:900">🧩 THE FLOOR</div>'
      +'<div style="font-size:4vh;font-weight:bold;color:#6ee7b7;margin-top:3vh">● Czekamy na rozpoczęcie gry</div>'
      +'<div style="font-size:3.4vh;color:#e2e8f0;margin-top:2vh">Wpisz graczy na tablecie i losuj pierwszego</div></div>';
    return;
  }
  var highlight=phase==='DRAW'?s.drawHighlight
    :phase==='CHOOSE'?s.turnPlayer
    :phase==='DUEL'?s.answeringPlayer:-1;
  var html='<div class="stars"></div>'+floorPlayersBar(s,highlight);
  if(phase==='DRAW'){
    html+='<div class="drawtitle">'+(s.drawWinner>=0
      ?'🎉 WYZYWA: '+esc(floorPlayer(s,s.drawWinner).name)
      :'🎲 LOSOWANIE GRACZA…')+'</div>'+floorGrid(s,'grid lower')+floorStatusPill(s);
  }else if(phase==='DUEL'){
    var duel=s.duelPlayers||[0,1],clocks=s.clocks||[0,0];
    var catCell=(s.cells&&s.cells[s.targetCell])?s.cells[s.targetCell]:{};
    var cat=(catCell.emoji?catCell.emoji+' ':'')+(catCell.name||'');
    function card(slot){
      var p=duel[slot],pl=floorPlayer(s,p);
      var active=s.answeringSlot===slot;
      return '<div class="pcard" style="border-color:'+FLOOR_COLORS[p]+';background:'+FLOOR_TINTS[p]+(active?'.40)':'.20)')+(active?';box-shadow:0 0 3.4vh '+FLOOR_TINTS[p]+'.6)':'')+'">'
        +'<div class="who">'+esc(pl.name)+'</div>'
        +'<div class="tm">'+(slot===0?'wyzywa':'broni pola')+'</div>'
        +'<div class="clock'+(clocks[slot]<=10?' low':'')+'" style="color:'+FLOOR_COLORS[p]+'">⏱ '+clocks[slot]+' s</div></div>';
    }
    var last='';
    html+='<div class="duel">'+card(0)
      +'<div class="word"><div class="pic"><div class="cat">'+esc(cat)+'</div>'+floorPicHtml(s,'images/')+'</div>'
      +last+'</div>'
      +card(1)+'</div>'+floorStatusPill(s);
  }else{
    html+=floorGrid(s,'grid')+floorStatusPill(s);
  }
  box.innerHTML=html;
}

/* Ankietowani (7.10): zmniejszaj skale pigulek (--sv), az kazdy
   wiersz z pytaniem i wszystkimi odpowiedziami zmiesci sie
   w swojej wysokosci — zadna odpowiedz nie moze byc ucieta. */
function fitSurvey(sv) {
  if (!sv || !sv.querySelectorAll || !sv.style.setProperty) return;
  var scale = 1;
  sv.style.setProperty('--sv', '1');
  function over() {
    var rows = sv.querySelectorAll('.row');
    for (var i = 0; i < rows.length; i++) {
      var limit = rows[i].clientHeight -
        (typeof window !== 'undefined' ? window.innerHeight * 0.018 : 0);
      var ch = rows[i].querySelector('.chips');
      var q = rows[i].querySelector('.q');
      if (ch && ch.offsetHeight > limit + 1) return true;
      if (q && q.offsetHeight > limit + 1) return true;
    }
    return false;
  }
  while (scale > 0.55 && over()) {
    scale = Math.round((scale - 0.04) * 100) / 100;
    sv.style.setProperty('--sv', String(scale));
  }
}

function renderBoard(d) {
  d = d || {};
  fxSetMode(d.mode);
  var isFloor = d.game === 'floor';
  if (isFloor) { renderFloor(d); return; }
  document.getElementById('main').style.display = 'block';
  var floorEl = document.getElementById('floor');
  if (floorEl) floorEl.style.display = 'none';
  var teams = Array.isArray(d.teams) ? d.teams : [{}, {}];
  [['team0', 0], ['team1', 1]].forEach(function(pair) {
    var el = document.getElementById(pair[0]);
    var html = teamHtml(teams[pair[1]], pair[1]);
    if (el._sig !== html) { el._sig = html; el.innerHTML = html; }
  });
  function active(t) {
    return (!isFloor && d.phase === 'PLAY' && d.activeTeam === t) ||
      (d.phase === 'STEAL' && d.activeTeam === 1 - t) ||
      (d.phase === 'DUEL' && d.duelAnsweringTeam === t);
  }
  document.getElementById('team0').className =
    'team team0' + (active(0) ? ' active' : '');
  document.getElementById('team1').className =
    'team team1 right' + (active(1) ? ' active' : '');
  var isFinal = d.phase === 'FINAL' || d.phase === 'FINAL_END';
  var showSurvey = isFinal && d.final && Array.isArray(d.final.survey);
  var poolVal = (isFinal && d.final) ? (d.final.total | 0) : (d.pool | 0);
  document.getElementById('pool').className = showSurvey ? 'finale' : '';
  document.getElementById('topbar').className =
    showSurvey ? 'surveybar' : '';
  if (showSurvey && !surveyWasShown) {
    surveyWasShown = true;
    animateFinalTotal(poolVal);
  } else {
    if (!showSurvey) surveyWasShown = false;
    document.getElementById('poolVal').textContent = poolVal;
  }
  document.getElementById('mult').textContent = isFloor ? 'THE FLOOR' :
    isFinal ? 'FINAŁ' :
    ('Runda ' + (d.round | 0) + (d.multiplier > 1 ? ' ×' + d.multiplier : ''));
  var wait = d.phase === 'SETUP' && !isFloor;
  var roundEnd = d.phase === 'ROUND_END';
  var duelInfo = d.phase === 'DUEL' && d.duel && (d.duel.stage | 0) !== 2;
  document.getElementById('topbar').style.display = (wait || isFloor) ? 'none' : 'flex';
  document.getElementById('wait').style.display = wait ? 'block' : 'none';
  if (wait) {
    document.getElementById('waitMode').textContent =
      d.game === 'lobby' ? 'Wybierz grę na tablecie'
        : 'Tryb: ' + (d.modeName || 'Losowy');
  }
  var di = document.getElementById('duelinfo');
  if (di) {
    di.innerHTML = duelInfo ? duelInfoHtml(d, teams) : '';
    di.style.display = duelInfo ? 'block' : 'none';
  }
  document.getElementById('question').style.display =
    (!isFloor && !wait && !isFinal && !roundEnd && !duelInfo && d.phase !== 'FINAL_PICK' && d.question) ? 'block' : 'none';
  document.getElementById('question').textContent = d.question || '';
  var answersEl = document.getElementById('answers');
  answersEl.style.display =
    (!isFloor && !wait && !isFinal && !roundEnd && !duelInfo && d.phase !== 'FINAL_PICK') ? 'flex' : 'none';
  answersEl.innerHTML = Array.isArray(d.answers) ? answersHtml(d.answers) : '';
  var hearts = '';
  for (var s = 0; s < 3; s++) {
    hearts += '<span' + (s < 3 - (d.strikes | 0) ? '' : ' class="off"') +
      '>♥</span>';
  }
  var strikesEl = document.getElementById('strikes');
  strikesEl.innerHTML = hearts;
  strikesEl.style.display =
    (!isFloor && !duelInfo && (d.phase === 'PLAY' || d.phase === 'STEAL' || d.phase === 'DUEL'))
      ? 'flex' : 'none';
  // Ekran wygranej rundy: gwiazda + karta odpowiedzi.
  var re = document.getElementById('roundend');
  if (roundEnd) {
    var winner = d.lastPoolWinner;
    var wname = (winner === 0 || winner === 1) && teams[winner]
      ? teamLabel(teams[winner]) : '';
    var sc = '';
    for (var t = 0; t < 2; t++) {
      sc += '<div class="sc' + (t === winner ? ' win' : '') + '"><span>' +
        avatarHtml(teams[t], t, 'sm') + ' ' +
        esc(teamLabel(teams[t])) + '</span><span>' +
        (teams[t] ? (teams[t].score | 0) : 0) + '</span></div>';
    }
    re.innerHTML = '<div class="left">' +
      avatarHtml(teams[winner], winner, 'xl') +
      '<div class="win">Rundę wygrywa drużyna ' + esc(wname) + '!</div>' +
      '<div class="pill">+' + (d.lastPool | 0) + ' punktów</div></div>' +
      '<div class="rq">' + esc(d.question || '') + '</div>' +
      '<div class="answers">' +
      (Array.isArray(d.answers) ? answersHtml(d.answers) : '') + '</div>' +
      '<div class="scores">' + sc + '</div>';
    re.style.display = 'block';
  } else {
    re.style.display = 'none';
  }
  var fp = document.getElementById('finalpick');
  if (fp) {
    if (d.phase === 'FINAL_PICK') {
      if (finalPickStatus !== (d.status || '')) {
        finalPickStatus = d.status || '';
        fp.innerHTML = finalPickHtml(finalPickStatus,
          teams[d.finalTeam | 0], d.finalTeam | 0);
      }
      fp.style.display = 'block';
    } else {
      finalPickStatus = null;
      fp.style.display = 'none';
    }
  }
  // Final: kolumny graczy renderowane przyrostowo (7.12) —
  // struktura budowana raz, aktualizowana tylko zmieniona komorka;
  // zlote punkty, animowane liczenie sumy, zielony baner wygranej
  // (bez fajerwerkow).
  var fin = document.getElementById('final');
  if (isFinal && d.final && !showSurvey) {
    renderFinalTable(fin, d);
  } else if (!isFinal) {
    resetFinalTable(fin);
    finalTotalShown = 0;
  }
  fin.style.display = (isFinal && !showSurvey) ? 'block' : 'none';
  if (isFinal && d.final && !showSurvey) {
    if (d.final.hiddenFirst && !hiddenFirstWas) {
      finalTotalShown = d.final.total | 0;
      var ftEl = document.getElementById('finalTotal');
      if (ftEl) ftEl.textContent = finalTotalShown;
    } else {
      animateFinalTotalHead(d.final.total | 0);
    }
  }
  hiddenFirstWas = !!(d.final && d.final.hiddenFirst);
  // Odpowiedzi ankietowanych (6.6, wg Gemini): tytul + legenda
  // w pigulce, wiersze wjezdzaja kolejno, iskry w tle,
  // bursztynowa plakietka FINAŁ z animowanym liczeniem sumy.
  var sh = '';
  if (showSurvey) {
    fxSetMode('ankietowani');
    sh = '<div class="head"><span>Tak odpowiadali ankietowani</span>' +
      '<span class="legend"><span class="star">★</span>' +
      ' = odpowiedź graczy</span></div>';
    for (var k = 0; k < d.final.survey.length; k++) {
      var sq = d.final.survey[k] || {};
      sh += '<div class="row" style="animation-delay:' + (k * 95) +
        'ms"><div class="q">' + esc(sq.question) +
        '</div><div class="chips">';
      var sa = Array.isArray(sq.answers) ? sq.answers : [];
      for (var m = 0; m < sa.length; m++) {
        var ans = sa[m] || {};
        var me = Array.isArray(ans.players) && ans.players.length > 0;
        var pn = Array.isArray(ans.playerNames) ? ans.playerNames : [];
        sh += '<span class="chip' + (me ? ' me' : '') + '">' +
          (me ? '★ ' : '') + esc(ans.text) + ' &nbsp;' +
          (ans.points | 0) +
          (pn.length ? ' (' + esc(pn.join(', ')) + ')' : '') +
          '</span>';
      }
      sh += '</div></div>';
    }
  }
  var sv = document.getElementById('survey');
  setHtml(sv, sh);
  sv.style.display = showSurvey ? 'flex' : 'none';
  if (showSurvey) fitSurvey(sv);
  var finalWon = d.phase === 'FINAL_END' && d.final && (d.final.total | 0) >= 200;
  document.getElementById('status').textContent =
    (wait || roundEnd || showSurvey || duelInfo || d.phase === 'FINAL_PICK'
      || isFloor || finalWon) ? '' : (d.status || '');
  var timerEl = document.getElementById('timer');
  if (typeof d.timer === 'number' && d.timer >= 0) {
    timerEl.textContent = '⏱ ' + (d.timer | 0) + ' s';
    timerEl.style.display = 'block';
  } else {
    timerEl.style.display = 'none';
  }
}

/* Kalambury: rysunek ze stanu st.strokes na calym ekranie
   (ta sama semantyka co tablica przegladarkowa BoardHtml). */
function renderDraw(st) {
  var cv = document.getElementById('draw');
  cv.width = window.innerWidth;
  cv.height = window.innerHeight;
  var g = cv.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, cv.width, cv.height);
  g.lineCap = 'round';
  g.lineJoin = 'round';
  var strokes = Array.isArray(st.strokes) ? st.strokes : [];
  for (var i = 0; i < strokes.length; i++) {
    var s = strokes[i] || {};
    var pts = Array.isArray(s.pts) ? s.pts : [];
    if (pts.length < 2) continue;
    g.strokeStyle = '#' + ('000000' + ((s.c || 0) >>> 0).toString(16)).slice(-6);
    g.lineWidth = Math.max(2, (s.w || 0.012) * cv.width);
    g.beginPath();
    for (var j = 0; j < pts.length; j += 2) {
      var x = pts[j] * cv.width, y = pts[j + 1] * cv.height;
      if (j === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    if (pts.length === 2) g.lineTo(pts[0] * cv.width + 0.1, pts[1] * cv.height + 0.1);
    g.stroke();
  }
  if (!strokes.length) {
    g.fillStyle = '#788296';
    g.font = 'bold ' + Math.round(cv.height * 0.04) + 'px Arial';
    g.textAlign = 'center';
    g.fillText('🎨 Kalambury — czekam na rysunek…', cv.width / 2, cv.height / 2);
  }
}

function showRenderError(err) {
  try {
    var el = document.getElementById('renderError');
    if (!el) {
      el = document.createElement('div');
      el.id = 'renderError';
      el.style.cssText = 'position:fixed;left:5vw;right:5vw;bottom:4vh;z-index:99;' +
        'background:rgba(127,29,29,.92);color:#fff;border-radius:2vh;' +
        'padding:2.5vh 3vw;font-size:3vh;font-weight:bold;text-align:center';
      document.body.appendChild(el);
    }
    el.textContent = '⚠️ Błąd wyświetlania tablicy: ' +
      (err && err.message ? err.message : err) +
      ' — rozłącz i połącz Cast jeszcze raz.';
    el.style.display = 'block';
  } catch (e) { /* komunikat nie moze wywrocic odbiornika */ }
}
function hideRenderError() {
  var el = document.getElementById('renderError');
  if (el) el.style.display = 'none';
}

var lastRenderSig = null;
function render(st, force) {
  lastRenderState = st;
  try {
    if (!force && st.mode !== 'draw') {
      var sig = st.mode + '|' + (st.hostName || '') + '|' +
        JSON.stringify(st.board || null);
      if (sig === lastRenderSig) return;
      lastRenderSig = sig;
    }
    var draw = document.getElementById('draw');
    var board = document.getElementById('board');
    var waiting = document.getElementById('waiting');
    if (st.mode === 'draw') {
      fxSetMode('losowy');
      waiting.style.display = 'none';
      board.style.display = 'none';
      draw.style.display = 'block';
      renderDraw(st);
    } else if (st.mode === 'board' && st.board) {
      waiting.style.display = 'none';
      draw.style.display = 'none';
      board.style.display = 'block';
      renderBoard(st.board);
    } else {
      fxSetMode('losowy');
      draw.style.display = 'none';
      board.style.display = 'none';
      waiting.style.display = 'flex';
      document.getElementById('waitingSub').textContent = st.hostName
        ? ('Połączono z tabletem „' + st.hostName + '” — zaraz zaczynamy…')
        : 'Czekam na połączenie z tabletu prowadzącego…';
    }
    hideRenderError();
  } catch (err) {
    if (window.console && console.error) console.error('render:', err);
    showRenderError(err);
  }
}

var audioCtx = null;
function playSound(type, volumePercent) {
  try {
    if (type === 5 || type === 6 || type === 7) return; // no-op (7.12)
    var vol = (typeof volumePercent === 'number')
      ? Math.max(0, Math.min(100, volumePercent)) : 100;
    if (vol <= 0) return;
    if (type === 2 || type === 9) {
      var errAudio = new Audio('data:audio/mpeg;base64,' +
        (type === 9 ? CHEER_SOUND_B64 : ERROR_SOUND_B64));
      errAudio.volume = vol / 100;
      var pr = errAudio.play();
      if (pr && pr.catch) pr.catch(function () {});
      return;
    }
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    var seconds = SOUND_DURATIONS[type] || 0.4;
    var rate = audioCtx.sampleRate;
    var buffer = audioCtx.createBuffer(1, Math.floor(rate * seconds), rate);
    var data = buffer.getChannelData(0);
    for (var i = 0; i < data.length; i++) {
      data[i] = toneSample(type, i / rate);
    }
    var src = audioCtx.createBufferSource();
    src.buffer = buffer;
    var gain = audioCtx.createGain();
    gain.gain.value = vol / 100;
    src.connect(gain);
    gain.connect(audioCtx.destination);
    src.start();
  } catch (e) { /* dźwięk nie może wywrócić tablicy */ }
}

function startReceiver() {
  var st = createState();
  // Hak diagnostyczny/testowy (bez danych gry): pozwala wstrzyknac
  // wiadomosc protokolu z konsoli przegladarki, np. w testach DOM.
  window.WIECZOR_GIER_RECEIVER = {
    state: st,
    apply: function (msg) {
      var effect = applyMessage(st, msg);
      if (!msg || (msg.type !== 'sound' && msg.type !== 'ping')) {
        render(st);
      }
      return effect;
    }
  };
  requestAnimationFrame(fxFrame);
  window.addEventListener('resize', function () { render(st, true); });

  // Podgląd w zwykłej przeglądarce: receiver.html?demo=1
  if (/[?&]demo=1/.test(window.location.search)) {
    applyMessage(st, { type: 'hello', name: 'Tablet (podgląd)' });
    var demoMode = /[?&]mode=([a-z-]+)/.exec(window.location.search);
    applyMessage(st, { type: 'state', state: {
      mode: demoMode ? demoMode[1] : 'losowy',
      modeName: demoMode ? demoMode[1] : 'Losowy',
      phase: 'PLAY', round: 1, multiplier: 1, pool: 45, strikes: 1,
      activeTeam: 0, status: 'Podgląd odbiornika — tak będzie wyglądać tablica',
      teams: [
        { name: 'Drużyna A', score: 120, players: ['Ania', 'Ola', 'Krzysiek'] },
        { name: 'Drużyna B', score: 85, players: ['Asia', 'Zbyszek', 'Babcia'] }
      ],
      question: 'Co robimy zaraz po przebudzeniu?',
      answers: [
        { text: 'Sprawdzić telefon', points: 35 },
        { text: 'Iść do łazienki', points: 25 },
        { text: null, points: null },
        { text: null, points: null },
        { text: null, points: null }
      ],
      timer: -1
    } });
    render(st);
    return;
  }

  if (!(window.cast && cast.framework)) {
    // Zwykła przeglądarka bez Cast: tylko ekran oczekiwania.
    render(st);
    return;
  }
  var context = cast.framework.CastReceiverContext.getInstance();
  context.addCustomMessageListener(GAME_NAMESPACE, function (event) {
    var effect = applyMessage(st, event.data);
    if (effect && effect.sound) playSound(effect.sound, effect.volume);
    if (effect && effect.reply) {
      try {
        context.sendCustomMessage(GAME_NAMESPACE,
          event.senderId, effect.reply);
      } catch (e) { /* tablet i tak ponowi hello */ }
    }
    // Dzwiek i ping nie zmieniaja tablicy — bez renderu, inaczej
    // tabele finalu odswiezalyby sie bez potrzeby.
    if (!event.data || (event.data.type !== 'sound'
        && event.data.type !== 'ping')) {
      render(st);
    }
  });
  context.addEventListener(
    cast.framework.system.EventType.SENDER_CONNECTED, function () {
      render(st);
    });
  context.addEventListener(
    cast.framework.system.EventType.SENDER_DISCONNECTED, function () {
      if (!context.getSenders().length) {
        applyMessage(st, { type: 'bye' });
        render(st);
      }
    });
  var options = new cast.framework.CastReceiverOptions();
  // Tablica ma wisieć tak długo, jak trwa gra — bez usypiania odbiornika.
  options.disableIdleTimeout = true;
  options.customNamespaces = {};
  options.customNamespaces[GAME_NAMESPACE] =
    cast.framework.system.MessageType.JSON;
  context.start(options);
  // Pierwszy render dopiero po starcie CAF — blad rysowania
  // (zabezpieczony w render) nie moze zablokowac odbiornika.
  render(st);
  // Zdjecia The Floor (dwa pliki floor-images*.js) pobieraja sie
  // w tle, po starcie odbiornika.
  setTimeout(ensureFloorImages, 3000);
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startReceiver);
  } else {
    startReceiver();
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    NAMESPACE: GAME_NAMESPACE,
    RECEIVER_VERSION: RECEIVER_VERSION,
    createState: createState,
    applyMessage: applyMessage,
    toneSample: toneSample,
    SOUND_DURATIONS: SOUND_DURATIONS,
    ERROR_SOUND_B64: ERROR_SOUND_B64,
    CHEER_SOUND_B64: CHEER_SOUND_B64,
    render: render,
    renderBoard: renderBoard,
    renderDraw: renderDraw,
    renderFloor: renderFloor,
    ensureFloorImages: ensureFloorImages,
    FLOOR_IMAGE_FILES: FLOOR_IMAGE_FILES
  };
}

/* ===== Surowy minimalizm 7.16: spadajace znaki zapytania =====
   We wszystkich stanach TV, za trescia; pozycja z czasu, wiec
   animacja nie restartuje sie przy aktualizacjach stanu. */
var FLOOR_COLORS=['#4a7db5','#c97a35','#4a9e6e','#8a6fc0'];
function fxFrame(){
  var cv=document.getElementById('fx');
  if(cv){
    cv.style.display='block';
    if(cv.width!==window.innerWidth||cv.height!==window.innerHeight){
      cv.width=window.innerWidth;cv.height=window.innerHeight;}
    var g=cv.getContext('2d'),w=cv.width,h=cv.height;
    var t=performance.now()/1000;
    g.clearRect(0,0,w,h);
    g.textAlign='center';
    for(var i=0;i<28;i++){
      var p=fxParts[i];
      var y=fxFrac(p.y+t*0.016*p.s);
      var x=p.x+Math.sin(t*0.7+p.p)*0.014;
      var size=h*(0.035+p.z*0.055);
      g.font='bold '+size+'px Arial';
      g.fillStyle=i%4===0?'rgba(240,168,50,.18)':'rgba(190,196,205,.16)';
      g.save();
      g.translate(x*w,y*(h+size)-size/2);
      g.rotate(Math.sin(t*0.9+p.p)*0.28);
      g.fillText('?',0,size*0.35);
      g.restore();
    }
  }
  requestAnimationFrame(fxFrame);
}
function duelInfoHtml(d, teams) {
  var duel = d.duel || {};
  var stage = duel.stage | 0;
  if (stage === 3) {
    return '<div class="title"><span>RUNDA ' + (d.round | 0) +
      '</span></div><div class="bottom">Kto pierwszy podniesie ' +
      'rękę albo krzyknie imię?</div>';
  }
  var winner = (typeof duel.winnerTeam === 'number') ? duel.winnerTeam : -1;
  var players = Array.isArray(duel.players) ? duel.players : ['', ''];
  var cards = '';
  for (var t = 0; t < 2; t++) {
    var isWin = stage >= 1 && winner === t;
    var isLose = stage >= 1 && winner >= 0 && winner !== t;
    cards += '<div class="card t' + t + (isWin ? ' win' : '') +
      (isLose ? ' lose' : '') + '"><div class="first">' +
      (isWin ? '⚡ PIERWSZY!' : '') + '</div>' +
      avatarHtml(teams[t], t, 'lg') +
      '<div class="pname">' + esc(players[t] || '') + '</div>' +
      '<div class="tname">' + esc(teamLabel(teams[t])) +
      '</div></div>';
    if (t === 0) cards += '<div class="vs">VS</div>';
  }
  var bottom = (stage >= 1 && winner >= 0)
    ? '⚡ Pierwszy: ' + esc(players[winner] || '') +
      ' — odpowiada jako pierwszy'
    : 'Kto pierwszy naciśnie swoją połowę na tablecie, odpowiada jako pierwszy';
  return '<div class="title"><span>POJEDYNEK</span></div>' +
    '<div class="cards">' + cards + '</div>' +
    '<div class="bottom' + (stage >= 1 ? ' win' : '') + '">' +
    bottom + '</div>';
}
function floorPlayersBar(s,highlight){
  var html='<div class="players">';
  for(var p=0;p<floorCount(s);p++){
    var pl=floorPlayer(s,p);
    html+='<div class="ppill'+(pl.alive?'':' out')+'" style="border-top:.8vh solid '+FLOOR_COLORS[p]+(p===highlight?';border-color:#f0a832;border-top-color:'+FLOOR_COLORS[p]:'')+'">'
      +'<div class="av" style="box-shadow:inset 0 0 0 .4vh '+FLOOR_COLORS[p]+'">'+esc(pl.avatar||'')+'</div>'
      +'<div><div class="nm">'+esc(pl.name)+(pl.alive?'':' ✕')+'</div>'
      +'<div class="ct" style="color:'+FLOOR_COLORS[p]+'">'+(pl.cells||0)+' pól</div></div></div>';
  }
  return html+'</div>';
}
function floorGridHtml716(s,cls){
  var cols=s.cols||4, rows=s.rows||4;
  var html='<div class="'+cls+'" style="grid-template-columns:repeat('+cols+',1fr);grid-template-rows:repeat('+rows+',1fr)">';
  (s.cells||[]).forEach(function(cell,i){
    var target=i===s.targetCell&&s.phase!=='CHOOSE'&&s.phase!=='DRAW';
    var owner=cell.owner||0;
    html+='<div class="cell o'+owner+((cell.attackable||target)?' atk':'')+'"'
      +(cell.fill?' style="background:'+cell.fill+'"':'')+'>'
      +'<div class="em">'+esc(cell.emoji||'')+'</div>'
      +'<div class="nm">'+esc(cell.name||'')+'</div></div>';
  });
  return html+'</div>';
}
var FLOOR_TINTS=['rgba(34,52,77,','rgba(74,47,26,','rgba(31,61,44,','rgba(53,42,77,'];

function floorGrid(s,cls){return floorGridHtml716(s,cls);}
