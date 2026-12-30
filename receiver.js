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
 *  sound {sound:1..8}      — dźwięk gry odtwarzany na TV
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
      if (n >= 1 && n <= 8) {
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
var SOUND_DURATIONS = { 1: 0.55, 2: 0.99, 3: 0.35, 4: 0.5, 5: 3.75, 7: 3.75, 8: 2.9 };

function hashNoise(n){var v=Math.sin(n*127.1)*43758.5453;return v-Math.floor(v);}
function smoothNoise(t,freq){
  var x=t*freq,i=Math.floor(x),f=x-i,u=f*f*(3-2*f);
  var a=hashNoise(i)*2-1,b=hashNoise(i+1)*2-1;
  return a+(b-a)*u;
}
function salvoSample(dt,seed){
  if(dt<0||dt>1.5)return 0;
  var thumpFreq=42+82*Math.exp(-dt*9);
  var thump=0.85*Math.exp(-dt*5.2)*Math.sin(2*Math.PI*thumpFreq*dt);
  var boom=0.55*Math.exp(-dt*6.5)*smoothNoise(dt+seed,140);
  var rumble=0.30*Math.exp(-dt*2.6)*smoothNoise(dt+seed*2,55);
  var crackle=0;
  if(dt>0.12&&hashNoise(Math.floor((dt+seed)*41))>0.62){
    crackle=0.20*Math.exp(-(dt-0.12)*2.8)*
      (hashNoise(Math.floor((dt+seed)*2400))*2-1);
  }
  return thump+boom+rumble+crackle;
}
function fireworksSample(t,wrap){
  // Same wybuchy (6.8), bez gwizdu rakiety; salwy w momentach
  // blyskow wizualnych: cykl 1,25 s, wybuchy 0,425/0,75/1,2125 s.
  var bursts=[0.425,0.75,1.2125];
  var seeds=[3.7,9.1,17.3,27.9,41.3,53.9,67.1,79.7,91.3];
  var v=0,k=0;
  for(var cycle=0;cycle<3;cycle++)
    for(var i=0;i<bursts.length;i++)
      v+=0.72*salvoSample(t-cycle*1.25-bursts[i],seeds[k++]);
  if(wrap)v+=0.72*salvoSample(t+3.75-2*1.25-bursts[2],seeds[8]);
  return Math.max(-1,Math.min(1,v));
}
function toneSample(type, t) {
  var v = 0;
  if (type === 1) { // DING — dobra odpowiedź
    var env1 = Math.exp(-t * 9.0);
    v = env1 * (0.55 * Math.sin(2 * Math.PI * 1567.98 * t) +
                0.30 * Math.sin(2 * Math.PI * 2093.0 * t) +
                0.15 * Math.sin(2 * Math.PI * 2637.0 * t));
  } else if (type === 2) { // BUZZ — MP3 z ERROR_SOUND_B64 (playSound)
    v = 0;
  } else if (type === 5 || type === 7) { // FIREWORKS (6.8)
    v = fireworksSample(t, type === 7);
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

/* Animowane tlo tablicy per tryb gry (6.1): snieg / fajerwerki /
   pisanki / slonce i fale / konfetti i balony. Canvas za panelami
   LED, efekty widoczne wokol tablicy, nie zaslaniaja tresci. */
var fxMode='losowy';
var fxParts=[];
(function(){var seed=1234;function rnd(){seed=(seed*1103515245+12345)%2147483648;return seed/2147483648;}
for(var i=0;i<90;i++)fxParts.push({x:rnd(),y:rnd(),s:0.5+rnd(),z:0.5+rnd(),p:rnd()*6.283,c:i%6});})();
var FXC=['#ff5a5a','#ffbe14','#5adc78','#50aaff','#dc78ff','#ff8cc8'];
var FXP=['#ffb7c5','#add8ff','#fff0aa','#bef2c8','#e6c8ff','#ffd6aa'];
function fxSetMode(m){fxMode=m||'losowy';}
var surveyWasShown=false;
var hiddenFirstWas=false;
/* 7.11: render przyrostowy — identyczny HTML nie przebudowuje DOM,
   a komorki finalu juz pokazane nie odtwarzaja animacji wejscia.
   Wczesniej kazda odpowiedz (i kazdy dzwiek fajerwerkow co ~3,75 s)
   robila fin.innerHTML=... i obie tabele wczytywaly sie od nowa. */
var htmlCache={};
function setHtml(el,html){
  if(!el)return false;
  if(htmlCache[el.id]===html)return false;
  htmlCache[el.id]=html;
  el.innerHTML=html;
  return true;
}
var finalSeenCells={};
/* Porownanie HTML finalu bez roznic animacji (noanim/delay): sam
   uplyw zegara zmienia tylko te atrybuty i nie moze przebudowac DOM. */
function setFinalHtml(el,html){
  if(!el)return false;
  var norm=function(h){return h.replace(/cell noanim/g,'cell')
    .replace(/animation-delay:[0-9]+ms/g,'animation-delay:X');};
  if(htmlCache[el.id]!==undefined
      && norm(htmlCache[el.id])===norm(html)){
    htmlCache[el.id]=html;
    return false;
  }
  return setHtml(el,html);
}
var finalTotalShown=0;
function animateFinalTotalHead(target){
  var from=finalTotalShown;
  if(from===target)return;
  finalTotalShown=target;
  var start=performance.now();
  function step(now){
    var t=Math.min((now-start)/700,1);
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
    var t=Math.min((now-start)/850,1);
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
      }else if(fxMode==='fajerwerki'){
        // Widowiskowe fajerwerki wygranej (6.7): rakiety i salwy
        // iskier opadajacych grawitacyjnie, za panelami wynikow.
        var FW=['#fbbf24','#a3e635','#38bdf8','#f472b6','#fff7d6','#a78bfa'];
        function fwRand(n){var v=Math.sin(n*127.1)*43758.5453;return v-Math.floor(v);}
        g.lineCap='round';
        for(var sIdx=0;sIdx<3;sIdx++){
          var cycle=1.25, local=t/cycle+sIdx*0.37;
          var salvoNo=Math.floor(local), f=local-salvoNo;
          var seed=salvoNo*131+sIdx*977+55;
          var cx=w*(0.14+fwRand(seed)*0.72);
          var cy=h*(0.13+fwRand(seed+1)*0.26);
          var col=FW[Math.abs(salvoNo+sIdx*2)%FW.length];
          if(f<0.34){
            var rf=f/0.34, eased=1-(1-rf)*(1-rf);
            var headY=h-20-eased*(h-20-cy);
            for(var k=0;k<14;k++){
              var kf=Math.max(0,rf-k*0.022), ke=1-(1-kf)*(1-kf);
              var ty=h-20-ke*(h-20-cy);
              g.globalAlpha=0.78*(1-k/14);g.fillStyle='#ffe6a0';
              g.beginPath();g.arc(cx+Math.sin((t+k*0.03)*22)*(2+k*0.7),ty,
                Math.max(0.6,3.4-k*0.16),0,6.283);g.fill();}
            g.globalAlpha=0.95;g.fillStyle='#fffbe6';
            g.beginPath();g.arc(cx,headY,4.2,0,6.283);g.fill();
          }else{
            var bt=(f-0.34)*cycle, life=1.05;
            if(bt<=life){
              if(bt<0.16){
                var fr=26+bt*420, gr=g.createRadialGradient(cx,cy,0,cx,cy,fr);
                gr.addColorStop(0,'rgba(255,247,214,'+(0.6*(1-bt/0.16))+')');
                gr.addColorStop(1,'rgba(255,247,214,0)');
                g.globalAlpha=1;g.fillStyle=gr;g.beginPath();
                g.arc(cx,cy,fr,0,6.283);g.fill();}
              for(var i2=0;i2<84;i2++){
                var ang=fwRand(seed+i2*3)*6.283;
                var speed=130+fwRand(seed+i2*3+1)*265;
                var vx=Math.cos(ang)*speed, vy=Math.sin(ang)*speed-36;
                var drag=0.85, sc=Math.min(w,h)/720;
                function pos(tt){return [cx+vx*(1-Math.exp(-drag*tt))/drag*sc,
                  cy+(vy*(1-Math.exp(-drag*tt))/drag+150*tt*tt)*sc];}
                var pp=pos(bt), qq=pos(Math.max(0,bt-0.045));
                var fade=1-bt/life;
                var tw=bt>0.55?0.45+0.55*Math.abs(Math.sin(t*26+i2*2.39)):1;
                g.globalAlpha=0.88*fade*tw;g.strokeStyle=col;
                g.lineWidth=3.2*fade+0.8;g.beginPath();
                g.moveTo(qq[0],qq[1]);g.lineTo(pp[0],pp[1]);g.stroke();
                g.fillStyle=col;g.beginPath();
                g.arc(pp[0],pp[1],2.3*fade+0.7,0,6.283);g.fill();}
            }
          }
        }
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
var floorImagesLoading = false;
function ensureFloorImages(){
  if(window.FLOOR_IMAGES || floorImagesLoading) return;
  floorImagesLoading = true;
  var sc = document.createElement('script');
  sc.src = 'floor-images.js';
  document.head.appendChild(sc);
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
      +'<div style="font-size:3.4vh;color:#e2e8f0;margin-top:2vh">Wpisz czterech graczy na tablecie i losuj</div></div>';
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
  var duelInfo = d.phase === 'DUEL' && d.duel && (d.duel.stage | 0) < 2;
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
  // Final: kolumny graczy, wiersze odslaniaja sie kolejno,
  // zlote punkty, animowane liczenie sumy, baner wygranej.
  var fh = '';
  if (isFinal && d.final && !showSurvey) {
    var names = Array.isArray(d.final.names) ? d.final.names : [];
    if (d.final.hiddenFirst) {
      fh = '<div class="head">FINAŁ — odpowiada ' + esc(names[1] || '') +
        ' • <span id="finalTotal"></span> pkt</div><div class="cols">';
    } else {
      fh = '<div class="head">FINAŁ — <span id="finalTotal"></span>' +
        ' / 200 pkt</div><div class="cols">';
    }
    for (var p = 0; p < names.length; p++) {
      fh += '<div class="col"><div class="pname">' + esc(names[p]) + '</div>';
      var rows = Array.isArray(d.final.rows) ? d.final.rows : [];
      for (var r = 0; r < 5; r++) {
        var c = (rows[r] && rows[r][p]) || {};
        if (c.text) {
          var cellKey = p + '_' + r + '_' + c.text + '_' +
            (c.points == null ? '' : (c.points | 0));
          var seen = !!finalSeenCells[cellKey];
          finalSeenCells[cellKey] = true;
          fh += '<div class="cell' + (seen ? ' noanim' : '') +
            '" style="animation-delay:' +
            (seen ? 0 : (p * 5 + r) * 60) + 'ms"><span class="txt">' +
            esc(c.text) + '</span><span class="pts">' +
            (c.points == null ? '' : (c.points | 0)) + '</span></div>';
        } else {
          fh += '<div class="cell hidden">🔒</div>';
        }
      }
      fh += '</div>';
    }
    fh += '</div>';
    if (d.phase === 'FINAL_END' && (d.final.total | 0) >= 200) {
      fxSetMode('ankietowani');
      fh += '<div class="banner"><span>🎉 200 punktów zdobytych!' +
        ' Wygrana w finale!</span></div>';
    }
  }
  if (!isFinal) finalSeenCells = {};
  var fin = document.getElementById('final');
  if (setFinalHtml(fin, fh)) {
    var ftNow = document.getElementById('finalTotal');
    if (ftNow) ftNow.textContent = finalTotalShown;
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
  if (finalWon) fxSetMode('fajerwerki');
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
var fireworksSource = null;
function stopFireworksSound() {
  if (fireworksSource) {
    try { fireworksSource.stop(); } catch (e) {}
    fireworksSource = null;
  }
}
function playSound(type, volumePercent) {
  try {
    if (type === 6) { stopFireworksSound(); return; }
    var vol = (typeof volumePercent === 'number')
      ? Math.max(0, Math.min(100, volumePercent)) : 100;
    if (vol <= 0) return;
    if (type === 2) {
      var errAudio = new Audio('data:audio/mpeg;base64,' + ERROR_SOUND_B64);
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
    if (type === 5 || type === 7) { stopFireworksSound(); fireworksSource = src; }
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
    // Dzwiek (np. petla fajerwerkow co ~3,75 s) i ping nie zmieniaja
    // tablicy — bez renderu, inaczej tabele finalu migaja w kolko.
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
        playSound(6);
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
  // Zdjecia The Floor (11 MB) pobieraja sie w tle, po starcie odbiornika.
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
    render: render,
    renderBoard: renderBoard,
    renderDraw: renderDraw,
    renderFloor: renderFloor
  };
}
