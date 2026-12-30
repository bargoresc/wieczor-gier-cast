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
   (computor fail), osadzony base64 - ten sam co w APK. */
var ERROR_SOUND_B64 =
  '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' +
  'iDkw2FNDkO8xqacbnsMbrFM6Er3prdKy8l39126v/6vkf/9v/tVJU4DUHPTEDSyrQlNEJrtygaF0iEMqrjtZATXHaIF9Sqi7SH3y' +
  'wKzhxdIC3hLRcJ3icPB1g8mUjtFWLwuz76ZSAwb41+i0eprJMsnuw11/Xwm5GPXLt5L//6v68ECy//tSxOYDy2yzGA5gxclmF+LB' +
  'vJi5jmgFSASlcpmx3MIw5CLkXrVaQciqssnQV1IX7Mw+uKiO/VwT/5NQZDvTYKPM2TDpTnuyrq1fGMvqhcEsr9y87wX1dJbE6lqO' +
  'dH85IyS4Z2u6e4U+3/6lDiTJ+gqRwVCEXRBAkU1NWFy5KPQklmzyUSYvZqbolJZ2s1v+o6YOXMmkcLZOWrTYIs3elnMjSYS29LfF' +
  'm/93otjUQaCYdMOFZZgK3vWcmmQT0oWKPQnTYxqgzei/YDN4q1SLYvT/+1LE6YMKrLUcTWEBgYycokGmGWDJgIAY2jKBjWOrUllI' +
  '1JqzHttYWucb/oChlNYesOq1Wrw1NS8Ic1+zMzeqms+k115wVUCoywyAqZH+GON+l1apsXHiX5Teu4dFpVNafKSKpUXG/Bf+/u+K' +
  'TEFNRTMuMTAwqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqABa+zlMFDAg5Ds7fuxgo' +
  'IEcjpoRmnyMirmRn+RmXyM///zUMDBo5Gf/7UsTrAwto6RINMMrBZRwiRYYY+DWQy//7LPP5UMmUMGBo6VD///kv6tQQJyMmWWl/' +
  'zImWWVDaoZGoYKFCOhkwUMCDoZGrBQaVTEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVV//tSxO6ADMS/Cgeww8FbHyCkMI+BVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVX/+1LE0APL' +
  'jaLCQQR1AAAANIAAAARVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVV' +
  'VVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQ==';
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
var SOUND_DURATIONS = { 1: 0.55, 2: 0.99, 3: 0.35, 4: 0.5, 8: 2.9, 9: 10.5 };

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
function avatarHtml(t, idx, cls) {
  if (!t || !t.avatar) return '';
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
  var html='<div class="'+cls+'">';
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
    var last='<div class="last">'+(s.lastWord?esc(s.lastWord):'')+'</div>';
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
  document.getElementById('team0').innerHTML = teamHtml(teams[0], 0);
  document.getElementById('team1').innerHTML = teamHtml(teams[1], 1);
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
    re.innerHTML = '<div class="left"><div class="star">★</div>' +
      avatarHtml(teams[winner], winner, 'lg') +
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
