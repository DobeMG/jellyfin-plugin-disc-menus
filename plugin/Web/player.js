'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const video = $('video'), canvas = $('overlay'), ctx = canvas.getContext('2d');
  let token = null, session = null, state = null;
  let mode = 'idle';            // idle | menu | title
  let segment = 0, menu = null, selected = 1, pressed = false;
  let title = null, offset = 0, audioId = 0x80;
  let busy = false, holdTimer = 0, barTimer = 0, toastTimer = 0, epoch = 0;
  const params = new URLSearchParams(location.search);
  const embedded = params.has('embed') && window.parent !== window;   // shown on top of Jellyfin by embed.js
  const tell = what => window.parent.postMessage({ discMenus: what }, location.origin);
  const overlays = new Map(), looped = new Set();
  let problem = false;

  // ---- server -------------------------------------------------------------
  async function api(method, path) {
    const r = await fetch('DiscMenus/' + path, { method, keepalive: method === 'DELETE', headers: { Authorization: `MediaBrowser Token="${token}"` } });
    if (r.status === 401) throw new Error('Sign in to Jellyfin in this browser first, then reload this page.');
    if (r.status === 404 && session) throw new Error('This disc was closed after being idle. Open it again.');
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
      clearTimeout(spin); $('spinner').hidden = true; busy = false; pressed = false; draw();
    }
  }

  // ---- disc states --------------------------------------------------------
  function enter(next) {
    epoch++; clearTimeout(holdTimer); clearTimeout(toastTimer); $('toast').hidden = true;
    state = next; menu = null; overlays.clear(); looped.clear(); problem = false; ctx.clearRect(0, 0, 720, 576);
    selected = state.selected || 1;
    for (const s of state.segments) for (const m of s.menus) if (m.spu) loadOverlay(m.spu.id);
    if (state.encrypted) notice("This disc is copy-protected, so its menu video can't be shown.");
    if (state.segments.length) playSegment(0, 0); else afterSegments();
  }

  function afterSegments() {
    if (state.end === 'title') playTitle(state.next.start);
    else if (state.end === 'loop') playSegment(state.loopSegment, state.loopAt);
    else if (state.end === 'stop') { close(); toast('The disc has finished.'); }
    // 'still': the last frame stays up until a button is pressed.
  }

  function setMode(m, wide) {
    mode = m;
    $('player').classList.toggle('in-title', m === 'title');
    $('player').style.setProperty('--ratio', wide ? 16 / 9 : 4 / 3);
  }

  function playSegment(i, at) {
    const id = String(state.segments[i].id), same = video.dataset.clip === id;
    setMode('menu', state.wide); segment = i;
    if (canvas.height !== state.height) canvas.height = state.height;
    // The first showing may be a live conversion, which can't be rewound; from then on the finished clip is used.
    const again = same && !looped.has(id);
    if (again) looped.add(id);
    if (!same || again) { problem = false; video.dataset.clip = id; video.src = `DiscMenus/Sessions/${session}/Clips/${id}.mp4${looped.has(id) ? '?loop' : ''}`; }
    if (at > 0 || (same && !again)) video.currentTime = at;
    start();
  }

  function playTitle(at) {
    const fresh = title !== state.next;
    title = state.next; menu = null; offset = Math.max(0, at || 0);
    setMode('title', title.wide); ctx.clearRect(0, 0, 720, 576);
    if (fresh) {
      $('audio').replaceChildren(...title.audio.map((a, i) => {
        let name = `Track ${i + 1}`;
        try { if (a.lang) name = new Intl.DisplayNames([navigator.language], { type: 'language' }).of(a.lang); } catch { /* keep the number */ }
        const channels = { 1: 'mono', 2: 'stereo', 6: '5.1' }[a.channels] || `${a.channels} ch`;
        return new Option(`${name} (${channels})`, a.streamId);
      }));
      $('audio').hidden = title.audio.length < 2;
      audioId = (title.audio.find(a => a.physical === title.activeAudio) || title.audio[0])?.streamId ?? 0x80;
      $('audio').value = audioId;
      $('seek').max = Math.floor(title.duration);
      $('marks').replaceChildren(...title.chapters.map(c => new Option('', Math.floor(c))));
    }
    video.dataset.clip = 'title';
    video.src = `DiscMenus/Sessions/${session}/Title.mp4?start=${offset.toFixed(2)}&audio=${audioId}&n=${epoch}`;
    start();
  }

  function start() {
    const p = video.play();
    if (p) p.catch(e => { if (e.name === 'NotAllowedError') $('start').hidden = false; });
  }

  const position = () => mode === 'title' ? offset + video.currentTime : 0;
  function seek(t) { epoch++; playTitle(Math.min(Math.max(0, t), Math.max(0, title.duration - 1))); }
  function chapter(step) {
    const now = position(), c = title.chapters;
    const i = Math.max(0, c.findLastIndex(x => x <= now + 0.5));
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
      if (document.activeElement !== $('seek')) $('seek').value = t;
      $('time').textContent = `${clock(t)} / ${clock(title.duration)}`;
      $('play').textContent = video.paused ? 'Play' : 'Pause';
      return;
    }
    if (mode !== 'menu') return;
    // Buttons without their picture are confusing, so wait for the first frame (unless it can't be shown).
    const waiting = video.readyState < 2 && !problem && !video.ended;
    $('loading').hidden = !waiting;
    if (waiting && !menu) return;
    const now = video.ended ? Infinity : video.currentTime;
    const m = state.segments[segment].menus.findLast(x => x.at <= now + 0.05) || null;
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
  canvas.addEventListener('click', e => {
    if (mode === 'title') { toggle(); return; }
    const b = buttonAt(e);
    if (b && !busy) { selected = b; press(); }
  });

  // ---- controls -----------------------------------------------------------
  const toggle = () => { if (video.paused) start(); else video.pause(); };
  const discMenu = () => command(`Menu?at=${position().toFixed(2)}`);
  const full = () => document.fullscreenElement ? document.exitFullscreen() : $('player').requestFullscreen();
  function clock(t) {
    t = Math.max(0, Math.floor(t));
    const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = String(t % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  function wake() {
    $('player').classList.add('active'); clearTimeout(barTimer);
    barTimer = setTimeout(() => $('player').classList.remove('active'), 3000);
  }

  // Stays up until the next screen.
  function notice(text) { clearTimeout(toastTimer); $('toast').textContent = text; $('toast').hidden = false; }

  function toast(text) {
    if (!session) { $('notice').textContent = text; $('notice').hidden = false; return; }
    $('toast').textContent = text; $('toast').hidden = false; clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
  }

  document.addEventListener('keydown', e => {
    if (!session || e.ctrlKey || e.altKey || e.metaKey) return;
    wake();
    if ($('bar').contains(document.activeElement) && !['Escape', 'm', 'M'].includes(e.key)) return;
    const menuKeys = { ArrowUp: () => move('up'), ArrowDown: () => move('down'), ArrowLeft: () => move('left'), ArrowRight: () => move('right'), Enter: press, ' ': press, ...(embedded && { Escape: close }) };
    const titleKeys = { ' ': toggle, Enter: toggle, ArrowLeft: () => seek(position() - 10), ArrowRight: () => seek(position() + 10), PageUp: () => chapter(1), PageDown: () => chapter(-1), Escape: discMenu, Backspace: discMenu };
    const run = (mode === 'title' ? titleKeys : menuKeys)[e.key] || ({ m: discMenu, M: discMenu, f: full, F: full })[e.key];
    if (run) { e.preventDefault(); run(); }
  });
  $('player').addEventListener('mousemove', wake);
  $('player').addEventListener('pointerdown', wake);
  const button = (id, fn) => $(id).addEventListener('click', () => { fn(); $('player').focus(); });
  button('play', toggle); button('prev', () => chapter(-1)); button('next', () => chapter(1));
  button('menu', discMenu); button('full', full); button('close', close);
  button('start', () => { $('start').hidden = true; start(); });
  $('seek').addEventListener('change', e => { seek(+e.target.value); $('player').focus(); });
  $('audio').addEventListener('change', e => { audioId = +e.target.value; seek(position()); $('player').focus(); });

  async function open(id) {
    if (busy) return;
    busy = true; $('notice').hidden = false; $('notice').textContent = 'Opening the disc…';
    try {
      const reply = await api('POST', `Sessions?itemId=${encodeURIComponent(id)}&language=${navigator.language.slice(0, 2).toLowerCase()}`);
      session = reply.session; document.title = reply.name;
      $('notice').hidden = true; $('library').hidden = true; $('player').hidden = false; $('player').focus(); wake();
      enter(reply.state);
    } catch (e) { toast(e.message); $('normal').hidden = false; } finally { busy = false; }
  }

  function close() {
    const id = session;
    epoch++; clearTimeout(holdTimer);
    mode = 'idle'; session = null; title = null; menu = null;
    video.pause(); video.removeAttribute('src'); delete video.dataset.clip; video.load();
    if (document.fullscreenElement) document.exitFullscreen();
    $('start').hidden = $('loading').hidden = $('toast').hidden = true; $('player').hidden = true; $('library').hidden = false; document.title = 'Disc Menus';
    if (id) api('DELETE', `Sessions/${id}`).catch(() => {});
    if (embedded) tell('close');
  }

  addEventListener('pagehide', () => {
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
      $('discs').replaceChildren(...discs.map(d => {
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
