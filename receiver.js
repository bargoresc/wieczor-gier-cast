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
var AVATAR_IMAGES ={"lis":"data:image/jpeg;base64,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","rys":"data:image/jpeg;base64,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","jelen":"data:image/jpeg;base64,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","sowa":"data:image/jpeg;base64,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","zajac":"data:image/jpeg;base64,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","wilk":"data:image/jpeg;base64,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"};
var ANIMAL_AVATARS = ['lis','rys','jelen','sowa','zajac','wilk'];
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
      +avatarHtml(pl,p,'floor')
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
        +avatarHtml(pl,p,'lg')+'<div class="who">'+esc(pl.name)+'</div>'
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
      +avatarHtml(pl,p,'floor')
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
