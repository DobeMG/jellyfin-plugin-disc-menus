'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const video = $('video'), canvas = $('overlay'), ctx = canvas.getContext('2d');
  let token = null, session = null, state = null;
  let mode = 'idle';            // idle | menu | title
  let segment = 0, menu = null, selected = 1, pressed = false;
  let title = null, offset = 0, audioId = 0x80;
  let busy = false, dragging = false, revealing = false, holdTimer = 0, barTimer = 0, toastTimer = 0, epoch = 0;
  // Some apps, like Jellyfin Media Player, have a browser without H.264 and AAC. Those get WebM instead.
  const format = video.canPlayType('video/mp4; codecs="avc1.64001F, mp4a.40.2"') ? 'mp4' : 'webm';
  // Jellyfin Media Player's browser is from 2020, which is too old for Array.findLast and replaceChildren.
  const lastIndex = (list, test) => { let i = list.length - 1; while (i >= 0 && !test(list[i])) i--; return i; };
  const fillWith = (parent, children) => { parent.textContent = ''; parent.append(...children); };
  const params = new URLSearchParams(location.search);
  const embedded = params.has('embed') && window.parent !== window;   // shown on top of Jellyfin by embed.js
  const tell = (what, more) => window.parent.postMessage({ discMenus: what, ...more }, location.origin);
  const overlays = new Map(), looped = new Set();
  let problem = false, itemId = null, speed = 1;
  let file = null, away = false;                  // the film's own video file, and whether Jellyfin's player is showing it
  let film = 0, watching = false, reported = 0;   // the film's title number, and whether Jellyfin is following it
  // The running title's subtitles. 'hidden' still shows the ones a disc forces, like translated signs.
  let subs = { stream: -1, hidden: true, key: '', after: 0, items: [], shown: '' }, remembered = null, polling = false;

  // ---- server -------------------------------------------------------------
  async function api(method, path) {
    const r = await fetch('DiscMenus/' + path, { method, keepalive: method === 'DELETE', headers: { Authorization: `MediaBrowser Token="${token}"` } });
    if (r.status === 401) throw new Error('Sign in to Jellyfin in this browser first, then reload this page.');
    if (r.status === 404 && session) throw new Error('This disc was closed after being idle. Open it again.');
    if (r.status === 503) throw new Error('Jellyfin is still starting. Wait a minute and try again.');
    const body = r.status === 204 ? null : await r.json().catch(() => null);
    if (!r.ok) throw new Error(body?.message || `The server returned an error (${r.status}).`);
    return body;
  }

  async function findToken() {
    const info = await (await fetch('System/Info/Public')).json();
    const servers = JSON.parse(localStorage.getItem('jellyfin_credentials') || '{}').Servers || [];
    return servers.find(s => s.Id === info.Id && s.AccessToken)?.AccessToken || null;
  }

  async function command(path) {
    if (busy || !session) return;
    busy = true;
    const spin = setTimeout(() => { $('spinner').hidden = false; }, 400);
    try {
      const reply = await api('POST', `Sessions/${session}/${path}`);
      if (session && reply.state.end !== 'stay') enter(reply.state);
    } catch (e) { toast(e.message); } finally {
      clearTimeout(spin); $('spinner').hidden = !away; busy = false; pressed = false; draw();
    }
  }

  // ---- disc states --------------------------------------------------------
  function enter(next) {
    stopWatching();
    epoch++; clearTimeout(holdTimer); clearTimeout(toastTimer); $('toast').hidden = true;
    state = next; menu = null; overlays.clear(); looped.clear(); problem = false; ctx.clearRect(0, 0, 720, 576);
    selected = state.selected || 1;
    for (const s of state.segments) for (const m of s.menus) if (m.spu) loadOverlay(m.spu.id);
    if (state.encrypted) notice("This disc is copy-protected, so its menu video can't be shown.");
    if (state.segments.length) playSegment(0, 0); else afterSegments();
  }

  function afterSegments() {
    if (state.end === 'title' && file?.titles.includes(state.next.title)) playFile(fileStart(state.next));
    else if (state.end === 'title') playTitle(state.next.start);
    else if (state.end === 'loop') playSegment(state.loopSegment, state.loopAt);
    else if (state.end === 'stop') { close(); toast('The disc has finished.'); }
    // 'still': the last frame stays up until a button is pressed.
  }

  function setMode(m, wide) {
    mode = m;
    $('player').classList.toggle('in-title', m === 'title'); closeChoices();
    $('player').style.setProperty('--ratio', wide ? 16 / 9 : 4 / 3);
  }

  function playSegment(i, at) {
    const id = String(state.segments[i].id), same = video.dataset.clip === id;
    setMode('menu', state.wide); segment = i;
    if (canvas.height !== state.height) canvas.height = state.height;
    // The first showing may be a live conversion, which can't be rewound; from then on the finished clip is used.
    const again = same && !looped.has(id);
    if (again) looped.add(id);
    if (!same || again) { problem = false; video.dataset.clip = id; video.src = `DiscMenus/Sessions/${session}/Clips/${id}.${format}${looped.has(id) ? '?loop' : ''}`; }
    if (at > 0 || (same && !again)) video.currentTime = at;
    start();
  }

  function playTitle(at) {
    const fresh = title !== state.next;
    if (canvas.height !== state.height) canvas.height = state.height;
    title = state.next; menu = null; offset = Math.max(0, at || 0);
    setMode('title', title.wide); ctx.clearRect(0, 0, 720, 576);
    if (fresh) {
      $('audio').disabled = title.audio.length < 2;
      $('subtitles').disabled = !title.subtitles.length;
      const active = title.activeSubtitle, kept = remembered?.session === session && remembered.title === title.title ? remembered : null;
      audioId = kept && kept.audio === title.activeAudio ? kept.audioId : (title.audio.find(a => a.physical === title.activeAudio) || title.audio[0])?.streamId ?? 0x80;
      // A negative number means the disc has subtitles switched off; the rest still says which language it would use.
      if (!title.subtitles.length) chooseSubtitles(-1, true);
      else if (kept && kept.subtitle === active) chooseSubtitles(kept.stream, kept.hidden);
      else chooseSubtitles(active === -1 ? title.subtitles[0].physical : active & 31, active < 0);
      $('seek').max = Math.floor(title.duration);
      fillWith($('ticks'), title.chapters.slice(1).map(c => { const t = document.createElement('i'); t.style.left = `${c / title.duration * 100}%`; return t; }));
    }
    video.dataset.clip = 'title';
    subs = { ...subs, key: String(epoch), after: 0, items: [], shown: '' };
    video.src = `DiscMenus/Sessions/${session}/Title.${format}?start=${offset.toFixed(2)}&audio=${audioId}&key=${epoch}`;
    start(); video.playbackRate = speed;
    if (fresh && title.title === film) { watching = true; report(''); } else report('/Progress');
  }

  // ---- a film kept as its own file ------------------------------------------
  // The disc only supplies the menus then. Jellyfin's player shows the file, and this page waits behind it.
  // A disc's clock drifts a few seconds from the file's over a long film, so a chapter's start comes from the file.
  function fileStart(next) {
    const chapter = file.chapters[next.part - 1], first = next.chapters[next.part - 1];
    if (!file.whole) return next.part > 1 ? chapter ?? 0 : 0;
    return chapter !== undefined && Math.abs(next.start - first) < 1 && Math.abs(chapter - first) < 15 ? chapter : next.start;
  }

  // Follows a language picked in the disc's menu. Otherwise Jellyfin's own preferences apply.
  function fileStreams(next) {
    const same = (a, b) => { try { return !!a && !!b && Intl.getCanonicalLocales(a)[0] === Intl.getCanonicalLocales(b)[0]; } catch { return false; } };
    const sound = next?.audio.find(a => a.physical === next.activeAudio), text = next?.activeSubtitle >= 0 && next.subtitles.find(s => s.physical === (next.activeSubtitle & 31));
    const audio = sound && sound.lang !== next.audio[0].lang ? file.streams.find(s => s.audio && same(s.lang, sound.lang)) : null;
    const subtitle = text ? file.streams.find(s => !s.audio && same(s.lang, text.lang)) : null;
    return { audio: audio?.index, subtitle: subtitle?.index };
  }

  function playFile(at, next) {
    if (!embedded) { close(); toast('Open this movie in Jellyfin and press Play there. Its film is a separate file that plays in Jellyfin.'); return; }
    video.pause(); video.removeAttribute('src'); delete video.dataset.clip; video.load();
    mode = 'idle'; menu = null; ctx.clearRect(0, 0, 720, 576); $('player').classList.remove('in-title'); $('loading').hidden = true;
    $('spinner').hidden = false; away = true;
    tell('film', { itemId: file.itemId, sourceId: file.sourceId, at, ...fileStreams(next === undefined ? state.next : next) });
  }

  addEventListener('message', async e => {
    if (!embedded || e.source !== window.parent || e.origin !== location.origin || !away) return;
    if (e.data?.discMenus === 'slow') toast('Jellyfin is still preparing the film. This can take a minute.', 110000);
    if (e.data?.discMenus === 'failed') { away = false; $('spinner').hidden = true; state ? await command('Menu') : close(); toast("Jellyfin's player didn't start the film."); }
    if (e.data?.discMenus !== 'back') return;
    away = false; $('toast').hidden = true; $('player').focus(); wake();
    // A film that ended continues as the disc says, usually to a menu. One that was stopped goes to the menu.
    await command(e.data.ended && state.end === 'title' ? 'Finish' : 'Menu');
    $('spinner').hidden = mode !== 'idle';
  });
  // The server closes discs that nobody uses for a while.
  setInterval(() => { if (away && session) fetch(`DiscMenus/Sessions/${session}/Subtitles?key=none&stream=0`).catch(() => {}); }, 240000);

  // ---- place and watched status ---------------------------------------------
  // Jellyfin keeps these itself, by its own rules, from the same reports its own player sends.
  // Only the film counts: trailers and extras are never reported.
  function report(event) {
    if (!watching) return;
    reported = Date.now();
    fetch('Sessions/Playing' + event, {
      method: 'POST', keepalive: true, headers: { Authorization: `MediaBrowser Token="${token}"`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ItemId: itemId, PositionTicks: Math.round(Math.min(position(), title.duration) * 1e7), IsPaused: video.paused, IsMuted: video.muted, CanSeek: true, PlayMethod: 'Transcode', PlaybackRate: speed })
    }).catch(() => {});
  }
  function stopWatching() { report('/Stopped'); watching = false; }
  setInterval(() => { if (Date.now() - reported > 9000) report('/Progress'); }, 1000);
  video.addEventListener('pause', () => { if (!video.ended) report('/Progress'); });
  video.addEventListener('playing', () => report('/Progress'));

  function start() {
    const p = video.play();
    if (p) p.catch(e => { if (e.name === 'NotAllowedError') $('start').hidden = false; });
  }

  const position = () => mode === 'title' ? offset + video.currentTime : 0;
  function seek(t) { epoch++; playTitle(Math.min(Math.max(0, t), Math.max(0, title.duration - 1))); }
  function chapter(step) {
    const now = position(), c = title.chapters;
    const i = Math.max(0, lastIndex(c, x => x <= now + 0.5));
    if (step < 0 && now - c[i] > 3) step = 0;
    if (i + step < c.length) seek(c[Math.max(0, i + step)]);
  }

  video.addEventListener('ended', () => {
    if (mode === 'title') { command('Finish'); return; }
    if (mode !== 'menu') return;
    const at = epoch;
    const next = () => {
      if (at !== epoch) return;
      if (segment + 1 < state.segments.length) playSegment(segment + 1, 0); else afterSegments();
    };
    const hold = state.segments[segment].hold;
    if (hold > 0) holdTimer = setTimeout(next, hold * 1000); else next();
  });
  video.addEventListener('error', async () => {
    if (!session || !video.getAttribute('src')) return;
    problem = true;
    const at = epoch;
    let reason = `This part of the disc couldn't be played (${video.error?.message || 'unknown error'}).`;
    if (mode === 'menu') {
      const r = await fetch(video.src).catch(() => null);
      if (r && !r.ok) reason = (await r.json().catch(() => null))?.message || `The menu's video couldn't be loaded (error ${r.status}).`;
      else r?.body?.cancel();
    }
    if (at === epoch && !state?.encrypted) notice(reason);
  });

  // ---- menu buttons -------------------------------------------------------
  async function loadOverlay(id) {
    if (overlays.has(id)) return;
    overlays.set(id, null);
    const at = epoch, r = await fetch(`DiscMenus/Sessions/${session}/Overlays/${id}`);
    if (!r.ok) return;
    const data = new Uint8Array(await r.arrayBuffer());
    if (at === epoch) { overlays.set(id, data); draw(); }
  }

  function tick() {
    requestAnimationFrame(tick);
    if (mode === 'title') {
      $('loading').hidden = video.readyState >= 2 || !!video.error;
      const t = position();
      if (!dragging) $('seek').value = t;
      fill($('seek'));
      const shown = +$('seek').value, left = Math.max(0, title.duration - t);
      $('time').textContent = clock(shown); $('left').textContent = '-' + clock(title.duration - shown);
      $('seek').setAttribute('aria-valuetext', clock(shown));
      $('ends').textContent = 'Ends at ' + new Date(Date.now() + left / speed * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      if ($('player').classList.toggle('paused', video.paused) !== ($('play').title === 'Play')) $('play').title = $('play').ariaLabel = video.paused ? 'Play' : 'Pause';
      drawSubtitles();
      return;
    }
    if (mode !== 'menu') return;
    // Buttons without their picture are confusing, so wait for the first frame (unless it can't be shown).
    const waiting = video.readyState < 2 && !problem && !video.ended;
    $('loading').hidden = !waiting;
    if (waiting && !menu) return;
    const now = video.ended ? Infinity : video.currentTime;
    const m = state.segments[segment].menus[lastIndex(state.segments[segment].menus, x => x.at <= now + 0.05)] || null;
    if (m === menu) return;
    const first = !menu;
    menu = m;
    if (m) {
      if (m.forceSelect && first) selected = m.forceSelect;
      selected = Math.min(Math.max(1, selected), m.buttons.length);
    }
    draw();
  }

  function draw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (mode !== 'menu' || !menu) return;
    const b = menu.buttons[selected - 1], colors = b && (pressed ? b.action : b.select), map = menu.spu && overlays.get(menu.spu.id);
    if (!map) {
      if (b && !menu.spu) { ctx.strokeStyle = pressed ? '#f55' : '#fc0'; ctx.lineWidth = 3; ctx.strokeRect(b.x, b.y, b.x2 - b.x, b.y2 - b.y); }
      return;
    }
    const w = 720, h = canvas.height, img = ctx.createImageData(w, h), d = img.data;
    for (let y = 0, i = 0; y < h; y++) {
      for (let x = 0; x < w; x++, i++) {
        const v = map[i];
        if (v > 3) continue;
        const c = (colors && x >= b.x && x <= b.x2 && y >= b.y && y <= b.y2 ? colors : menu.spu.colors)[v];
        d[i * 4] = c[0]; d[i * 4 + 1] = c[1]; d[i * 4 + 2] = c[2]; d[i * 4 + 3] = c[3] * 17;
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  // ---- subtitles ----------------------------------------------------------
  // Reads one DVD subtitle: its pictures stay packed until shown, its commands become timed steps.
  function parseSubtitle(item) {
    const d = Uint8Array.from(atob(item.data), c => c.charCodeAt(0)), u16 = p => d[p] << 8 | d[p + 1];
    const steps = [];
    let now = { on: false, forced: false, colors: [0, 0, 0, 0], alpha: [0, 0, 0, 0], box: null, fields: null };
    for (let p = u16(2), guard = 0; p + 4 <= d.length && guard < 100; guard++) {
      const at = item.at + u16(p) * 1024 / 90000, next = u16(p + 2);
      now = { ...now };
      for (let q = p + 4; q < d.length && d[q] !== 0xff;) {
        const c = d[q++], nibbles = () => [d[q + 1] & 15, d[q + 1] >> 4, d[q] & 15, d[q] >> 4];
        if (c === 0) now.on = now.forced = true;
        else if (c === 1) now.on = true;
        else if (c === 2) now.on = false;
        else if (c === 3) { now.colors = nibbles(); q += 2; }
        else if (c === 4) { now.alpha = nibbles(); q += 2; }
        else if (c === 5) {
          now.box = [d[q] << 4 | d[q + 1] >> 4, (d[q + 1] & 15) << 8 | d[q + 2], d[q + 3] << 4 | d[q + 4] >> 4, (d[q + 4] & 15) << 8 | d[q + 5]];
          q += 6;
        } else if (c === 6) { now.fields = [u16(q), u16(q + 2)]; q += 4; }
        else if (c === 7) q += Math.max(2, u16(q));
        else break;
      }
      steps.push({ at, ...now });
      if (next <= p) break;
      p = next;
    }
    const palette = (item.palette.match(/.{6}/g) || []).map(c => [0, 2, 4].map(k => parseInt(c.slice(k, k + 2), 16)));
    return { d, steps, palette };
  }

  function paintSubtitle({ d, palette }, s) {
    if (!s.box || !s.fields) return;
    const [x1, x2, y1, y2] = s.box, w = x2 - x1 + 1, h = y2 - y1 + 1;
    if (w < 1 || h < 1 || w > 720 || h > 576) return;
    const img = ctx.createImageData(w, h), colors = s.colors.map((c, i) => [...(palette[c] || [255, 255, 255]), s.alpha[i] * 17]);
    for (let field = 0; field < 2; field++) {
      let n = s.fields[field] * 2;
      const nibble = () => { const b = d[n >> 1] || 0; return n++ & 1 ? b & 15 : b >> 4; };
      for (let y = field; y < h; y += 2) {
        for (let x = 0; x < w;) {
          let v = nibble();
          if (v < 4) { v = v << 4 | nibble(); if (v < 16) { v = v << 4 | nibble(); if (v < 64) v = v << 4 | nibble(); } }
          const end = v < 4 ? w : Math.min(w, x + (v >> 2));
          for (; x < end; x++) img.data.set(colors[v & 3], (y * w + x) * 4);
        }
        if (n & 1) n++;
      }
    }
    ctx.putImageData(img, x1, y1);
  }

  function drawSubtitles() {
    const now = video.currentTime;
    // Each subtitle replaces the one before it, even if that one never said when to stop.
    const i = lastIndex(subs.items, s => s.steps.length && s.steps[0].at <= now);
    const j = i < 0 ? -1 : lastIndex(subs.items[i].steps, s => s.at <= now), step = j < 0 ? null : subs.items[i].steps[j];
    const shown = step?.on && (!subs.hidden || step.forced) ? `${subs.stream} ${i} ${j}` : '';
    if (shown === subs.shown) return;
    subs.shown = shown; ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (shown) paintSubtitle(subs.items[i], step);
  }

  async function pollSubtitles() {
    if (mode !== 'title' || polling || subs.stream < 0) return;
    polling = true;
    const { key, stream } = subs;
    try {
      const r = await fetch(`DiscMenus/Sessions/${session}/Subtitles?key=${key}&stream=${stream}&after=${subs.after}`);
      const data = r.ok ? await r.json() : null;
      if (data && key === subs.key && stream === subs.stream) {
        subs.items.push(...data.items.map(parseSubtitle)); subs.after = Math.max(subs.after, data.last);
      }
    } catch { /* Tried again in a moment. */ } finally { polling = false; }
  }
  // Often until the first ones are in, then now and then: they arrive ahead of the picture.
  let polls = 0;
  setInterval(() => { if (!subs.items.length || ++polls % 5 === 0) pollSubtitles(); }, 150);

  function chooseSubtitles(stream, hidden) {
    if (stream !== subs.stream) subs = { ...subs, stream, after: 0, items: [] };
    subs.hidden = hidden; subs.shown = '?';
    $('subtitles').classList.toggle('on', !hidden);
    pollSubtitles();
  }

  function move(dir) {
    const to = menu?.buttons[selected - 1]?.[dir];
    if (!to || to > menu.buttons.length || busy) return;
    selected = to; draw();
    if (menu.buttons[to - 1].auto) press();
  }

  function press() {
    if (!menu || busy) return;
    pressed = true; draw();
    command(`Activate?menu=${menu.id}&button=${selected}`);
  }

  function buttonAt(e) {
    if (mode !== 'menu' || !menu) return 0;
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width * 720, y = (e.clientY - r.top) / r.height * canvas.height;
    return menu.buttons.findIndex(b => x >= b.x && x <= b.x2 && y >= b.y && y <= b.y2) + 1;
  }

  canvas.addEventListener('mousemove', e => {
    const b = buttonAt(e);
    canvas.style.cursor = b ? 'pointer' : '';
    if (b && b !== selected && !busy) { selected = b; draw(); }
  });
  canvas.addEventListener('dblclick', () => { if (mode === 'title') full(); });
  canvas.addEventListener('click', e => {
    if (!$('choices').hidden) { closeChoices(); return; }
    if (mode === 'title') { if (!revealing) toggle(); return; }
    const b = buttonAt(e);
    if (b && !busy) { selected = b; press(); }
  });

  // ---- controls -----------------------------------------------------------
  const toggle = () => { if (video.paused) start(); else video.pause(); };
  const discMenu = () => command(`Menu?at=${position().toFixed(2)}`);
  // Inside Jellyfin the whole page goes full screen. If only this frame did, Jellyfin's own player would appear
  // behind it when a film is a separate file, and couldn't be clicked.
  const screenDoc = embedded ? window.parent.document : document;
  let madeFull = false;
  function full() {
    if (screenDoc.fullscreenElement) { screenDoc.exitFullscreen(); return; }
    (embedded ? screenDoc.documentElement : $('player')).requestFullscreen().then(() => { madeFull = true; }, () => toast("Full screen isn't available here."));
  }
  function clock(t) {
    t = Math.max(0, Math.floor(t));
    const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = String(t % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  const fill = range => range.style.setProperty('--at', `${(range.value - range.min) / (range.max - range.min || 1) * 100}%`);

  function languageName(code, fallback) {
    try { if (code) return new Intl.DisplayNames([navigator.language], { type: 'language' }).of(code); } catch { /* keep the number */ }
    return fallback;
  }

  // ---- choices ------------------------------------------------------------
  let opener = null;
  function closeChoices(refocus) {
    if ($('choices').hidden) return;
    $('choices').hidden = true; $('player').classList.remove('choosing');
    if (refocus) opener?.focus(); else $('player').focus();
    opener = null;
  }
  function choose(from, list) {
    if (opener === from) { closeChoices(); return; }
    opener = from;
    fillWith($('choices'), list.map(([label, checked, pick]) => {
      const b = document.createElement('button');
      b.textContent = label; b.setAttribute('role', 'menuitemradio'); b.setAttribute('aria-checked', checked);
      b.addEventListener('click', () => { closeChoices(); pick(); });
      return b;
    }));
    $('choices').hidden = false; $('player').classList.add('choosing');
    ($('choices').querySelector('[aria-checked=true]') || $('choices').firstChild).focus();
  }

  // A choice made here lasts until the disc's own menu changes it.
  const remember = () => { remembered = { session, title: title.title, audio: title.activeAudio, subtitle: title.activeSubtitle, audioId, stream: subs.stream, hidden: subs.hidden }; };
  const kinds = { 2: 'large', 3: 'children', 5: 'captions', 6: 'large captions', 7: 'children captions', 9: 'forced', 13: 'commentary', 14: 'commentary', 15: 'commentary' };
  function subtitleChoices() {
    const list = title.subtitles.filter((s, i, all) => all.findIndex(o => o.physical === s.physical) === i);
    return [['Off', subs.hidden, () => { chooseSubtitles(subs.stream, true); remember(); }], ...list.map((s, i) => [
      languageName(s.lang, `Subtitle ${i + 1}`) + (kinds[s.kind] ? ` (${kinds[s.kind]})` : ''),
      !subs.hidden && subs.stream === s.physical, () => { chooseSubtitles(s.physical, false); remember(); }])];
  }
  function audioChoices() {
    return title.audio.map((a, i) => [
      `${languageName(a.lang, `Track ${i + 1}`)} (${{ 1: 'mono', 2: 'stereo', 6: '5.1' }[a.channels] || `${a.channels} ch`})`,
      a.streamId === audioId, () => { audioId = a.streamId; remember(); seek(position()); }]);
  }

  function setVolume(v, muted) {
    video.volume = Math.min(1, Math.max(0, v)); video.muted = muted;
    $('volume').value = muted ? 0 : video.volume * 100; fill($('volume'));
    $('player').classList.toggle('muted', muted || !video.volume);
    $('mute').title = $('mute').ariaLabel = muted ? 'Unmute' : 'Mute';
    try { localStorage.setItem('discMenusVolume', video.volume); } catch { /* not remembered */ }
  }

  function showFavorite(on) {
    $('favorite').classList.toggle('on', on);
    $('favorite').title = $('favorite').ariaLabel = on ? 'Remove from favorites' : 'Add to favorites';
  }
  async function favorite(change) {
    const id = itemId;
    try {
      const r = await fetch(change ? `UserFavoriteItems/${id}` : `UserItems/${id}/UserData`, {
        method: !change ? 'GET' : $('favorite').classList.contains('on') ? 'DELETE' : 'POST', headers: { Authorization: `MediaBrowser Token="${token}"` } });
      if (!r.ok) throw new Error();
      const data = await r.json();
      if (id === itemId) showFavorite(data.IsFavorite);
    } catch { if (change) toast("Couldn't change the favorite."); }
  }

  function pip() {
    if (document.pictureInPictureElement) document.exitPictureInPicture();
    else video.requestPictureInPicture().catch(() => toast("Picture in picture isn't available right now."));
  }

  function askResume(reply) {
    $('resume-name').textContent = reply.name; $('resume-at').textContent = `You stopped at ${clock(reply.resume)}`;
    $('resume-film').textContent = `Resume from ${clock(reply.resume)}`;
    $('resume').hidden = false; $('player').classList.add('asking'); $('resume-film').focus();
    const id = session, answer = go => () => { endAsking(); $('player').focus(); if (session === id) go(); };
    $('resume-menu').onclick = answer(() => enter(reply.state));
    $('resume-film').onclick = answer(async () => {
      if (file) { state = reply.state; playFile(reply.resume, null); return; }
      $('spinner').hidden = false;
      try {
        const next = (await api('POST', `Sessions/${id}/Film`)).state;
        if (session !== id) return;
        // Some discs send the viewer somewhere else first; then just follow the disc.
        if (next.end === 'title' && next.next.title === film) { next.segments = []; next.next.start = reply.resume; }
        enter(next);
      } catch (e) { if (session === id) { enter(reply.state); toast(`${e.message} Here's the disc menu instead.`); } } finally { $('spinner').hidden = !away; }
    });
  }
  function endAsking() { $('resume').hidden = true; $('player').classList.remove('asking'); }

  function wake() {
    $('player').classList.add('active'); clearTimeout(barTimer);
    barTimer = setTimeout(() => $('player').classList.remove('active'), 3000);
  }

  // Stays up until the next screen.
  function notice(text) { clearTimeout(toastTimer); $('toast').textContent = text; $('toast').hidden = false; }

  function toast(text, time = 5000) {
    if (!session) { $('notice').textContent = text; $('notice').hidden = false; return; }
    $('toast').textContent = text; $('toast').hidden = false; clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, time);
  }

  document.addEventListener('keydown', e => {
    if (!session || e.ctrlKey || e.altKey || e.metaKey) return;
    wake();
    if (!$('resume').hidden) {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); $(document.activeElement === $('resume-film') ? 'resume-menu' : 'resume-film').focus(); }
      return;
    }
    if (!$('choices').hidden) {
      const all = [...$('choices').children], i = all.indexOf(document.activeElement), step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (e.key === 'Escape') { e.preventDefault(); closeChoices(true); }
      if (step) { e.preventDefault(); all[(i + step + all.length) % all.length].focus(); }
      return;
    }
    if (document.activeElement.closest?.('.controls') && !['Escape', 'm', 'M'].includes(e.key)) return;
    const menuKeys = { ArrowUp: () => move('up'), ArrowDown: () => move('down'), ArrowLeft: () => move('left'), ArrowRight: () => move('right'), Enter: press, ' ': press, ...(embedded && { Escape: close }) };
    const titleKeys = { ' ': toggle, Enter: toggle, ArrowLeft: () => seek(position() - 10), ArrowRight: () => seek(position() + 30), ArrowUp: () => setVolume(video.volume + .05, false), ArrowDown: () => setVolume(video.volume - .05, false), PageUp: () => chapter(1), PageDown: () => chapter(-1), Escape: discMenu, Backspace: discMenu };
    const run = (mode === 'title' ? titleKeys : menuKeys)[e.key] || ({ m: discMenu, M: discMenu, f: full, F: full })[e.key];
    if (run) { e.preventDefault(); run(); }
  });
  $('player').addEventListener('mousemove', wake);
  // A tap on a touchscreen first brings the controls back, without pausing the film.
  $('player').addEventListener('pointerdown', e => { revealing = e.pointerType === 'touch' && !$('player').classList.contains('active'); wake(); }, true);
  const button = (id, fn) => $(id).addEventListener('click', () => { fn(); $('player').focus(); });
  button('play', toggle); button('prev', () => chapter(-1)); button('next', () => chapter(1));
  button('menu', discMenu); button('full', full); button('close', close);
  button('start', () => { $('start').hidden = true; start(); });
  button('back', () => seek(position() - 10)); button('ahead', () => seek(position() + 30));
  button('favorite', () => favorite(true)); button('pip', pip); button('mute', () => setVolume(video.volume || .5, !video.muted));
  $('subtitles').addEventListener('click', () => choose($('subtitles'), subtitleChoices()));
  $('audio').addEventListener('click', () => choose($('audio'), audioChoices()));
  $('settings').addEventListener('click', () => choose($('settings'), [.5, .75, 1, 1.25, 1.5, 2].map(x => [x === 1 ? 'Normal speed' : `${x}x speed`, x === speed, () => { speed = video.playbackRate = x; }])));
  $('pip').hidden = !document.pictureInPictureEnabled;
  $('volume').addEventListener('input', e => setVolume(e.target.value / 100, false));
  $('seek').addEventListener('input', () => { dragging = true; });
  $('seek').addEventListener('change', e => { dragging = false; seek(+e.target.value); $('player').focus(); });
  $('track').addEventListener('mousemove', e => {
    if (mode !== 'title') return;
    const r = $('ticks').getBoundingClientRect(), at = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), t = at * title.duration;
    $('hint').textContent = `${clock(t)}${title.chapters.length > 1 ? ` · Chapter ${lastIndex(title.chapters, c => c <= t) + 1}` : ''}`;
    $('hint').style.left = `${8 + at * r.width}px`; $('hint').hidden = false;
  });
  $('track').addEventListener('mouseleave', () => { $('hint').hidden = true; });
  let stored = 1;
  try { stored = parseFloat(localStorage.getItem('discMenusVolume') ?? '1'); } catch { /* full volume */ }
  setVolume(Number.isFinite(stored) ? stored : 1, false);

  async function open(id) {
    if (busy) return;
    busy = true; $('notice').hidden = false; $('notice').textContent = 'Opening the disc…';
    try {
      const reply = await api('POST', `Sessions?itemId=${encodeURIComponent(id)}&language=${navigator.language.slice(0, 2).toLowerCase()}`);
      session = reply.session; document.title = $('name').textContent = reply.name; itemId = id; showFavorite(false); favorite(false);
      $('notice').hidden = true; $('library').hidden = true; $('player').hidden = false; $('player').focus(); wake();
      film = reply.film; file = reply.file;
      if (reply.resume > 0 && !params.has('fresh')) askResume(reply); else enter(reply.state);
    } catch (e) { toast(e.message); $('normal').hidden = false; } finally { busy = false; }
  }

  function close() {
    const id = session;
    stopWatching(); endAsking(); away = false; $('spinner').hidden = true;
    epoch++; clearTimeout(holdTimer);
    closeChoices(); mode = 'idle'; session = null; title = null; menu = null;
    if (document.pictureInPictureElement) document.exitPictureInPicture();
    video.pause(); video.removeAttribute('src'); delete video.dataset.clip; video.load();
    if (madeFull && screenDoc.fullscreenElement) screenDoc.exitFullscreen();
    madeFull = false;
    $('start').hidden = $('loading').hidden = $('toast').hidden = true; $('player').hidden = true; $('library').hidden = false; document.title = 'Disc Menus';
    if (id) api('DELETE', `Sessions/${id}`).catch(() => {});
    if (embedded) tell('close');
  }

  addEventListener('pagehide', () => {
    stopWatching();
    if (session) fetch(`DiscMenus/Sessions/${session}`, { method: 'DELETE', keepalive: true, headers: { Authorization: `MediaBrowser Token="${token}"` } });
  });

  document.body.classList.toggle('embed', embedded);
  $('leave').addEventListener('click', () => tell('close'));
  $('normal').addEventListener('click', () => tell('normal'));

  (async () => {
    try {
      token = await findToken();
      if (!token) throw new Error('Sign in to Jellyfin in this browser first, then reload this page.');
      const wanted = params.get('itemId');
      if (embedded) { open(wanted); return; }
      const discs = await api('GET', 'Discs');
      $('notice').hidden = discs.length > 0;
      if (!discs.length) $('notice').textContent = 'No DVD images found in your libraries. Add an .iso file or a VIDEO_TS folder and scan the library.';
      fillWith($('discs'), discs.map(d => {
        const li = document.createElement('li'), b = document.createElement('button'), art = document.createElement('span');
        art.className = 'art';
        if (d.image) art.style.backgroundImage = `url("Items/${d.id}/Images/Primary?maxWidth=300")`; else art.textContent = 'DVD';
        b.append(art, d.name + (d.year ? ` (${d.year})` : ''));
        b.addEventListener('click', () => open(d.id));
        li.append(b);
        return li;
      }));
      if (wanted) open(wanted);
    } catch (e) { toast(e.message); $('normal').hidden = false; }
  })();
  tick();
})();
