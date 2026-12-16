'use strict';
// Runs inside Jellyfin's web interface: Play on a DVD image opens its menu on top of the page.
(() => {
  const player = new URL('../DiscMenus', document.currentScript.src).href;
  // iPhone and iPad browsers can't play the disc streams yet, so Play keeps working as usual there.
  if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return;

  let discs = new Set(), token = null, loaded = 0, loading = false, overlay = null, bypass = false;

  function currentToken() {
    try {
      const fromApp = window.ApiClient?.accessToken?.();
      if (fromApp) return fromApp;
      const servers = JSON.parse(localStorage.getItem('jellyfin_credentials') || '{}').Servers || [];
      return servers.find(s => s.AccessToken)?.AccessToken || null;
    } catch { return null; }
  }

  // Play has to be answered at once, so the list of DVD images is kept ready.
  async function refresh() {
    const now = currentToken();
    if (!now) { discs = new Set(); token = null; return; }
    if (loading || (now === token && Date.now() - loaded < 60000)) return;
    loading = true;
    try {
      const r = await fetch(player + '/Discs', { headers: { Authorization: `MediaBrowser Token="${now}"` } });
      if (r.ok) { discs = new Set((await r.json()).flatMap(d => d.ids)); token = now; loaded = Date.now(); }
    } catch { /* Play keeps working as usual. */ } finally { loading = false; }
  }

  function itemOf(button) {
    if (button.closest('#itemDetailPage, .itemDetailPage') && !button.closest('.card, .listItem')) {
      return new URLSearchParams(location.hash.split('?')[1] || '').get('id');
    }
    return button.closest('[data-id]')?.dataset.id || null;
  }

  // ---- a film kept as its own file, shown by Jellyfin's player ------------
  const inPlayer = () => location.hash.startsWith('#/video');
  const toDisc = (what, more) => overlay?.frame.contentWindow?.postMessage({ discMenus: what, ...more }, location.origin);

  async function playFilm({ itemId, sourceId, at, audio, subtitle }) {
    const mine = overlay;
    mine.film = { from: location.hash, ended: false, shown: false };
    try {
      const headers = { Authorization: `MediaBrowser Token="${currentToken()}"` }, root = new URL('../', player + '/');
      const device = window.ApiClient?.deviceId?.();
      const sessions = await (await fetch(new URL('Sessions', root), { headers })).json();
      const here = sessions.find(s => s.DeviceId === device && s.UserId === window.ApiClient.getCurrentUserId());
      const query = new URLSearchParams({ playCommand: 'PlayNow', itemIds: itemId, mediaSourceId: sourceId, startPositionTicks: Math.round(at * 1e7) });
      if (audio !== undefined) query.set('audioStreamIndex', audio);
      if (subtitle !== undefined) query.set('subtitleStreamIndex', subtitle);
      const r = await fetch(new URL(`Sessions/${here.Id}/Playing?${query}`, root), { method: 'POST', headers });
      if (!r.ok) throw new Error(r.status);
      // A slow server can need a minute to start far into a film, so say so first and give up much later.
      const film = mine.film, waiting = () => overlay === mine && mine.film === film && !film.shown;
      setTimeout(() => { if (waiting()) toDisc('slow'); }, 10000);
      setTimeout(() => { if (waiting()) { mine.film = null; toDisc('failed'); } }, 120000);
    } catch { if (overlay === mine) { mine.film = null; toDisc('failed'); } }
  }

  // Returns whether the change of page belongs to the film, so the disc has to stay open.
  function followFilm() {
    const film = overlay?.film;
    if (!film) return false;
    if (inPlayer()) {
      if (!film.shown) {
        // Hand the keyboard to Jellyfin's player too, and never leave it behind a full screen frame.
        overlay.frame.blur(); window.focus();
        if (document.fullscreenElement === overlay.frame) document.exitFullscreen();
      }
      film.shown = true; overlay.box.style.visibility = 'hidden'; document.documentElement.style.overflow = overlay.scroll;
      return true;
    }
    if (!film.shown) return location.hash === film.from;
    if (location.hash !== film.from) return false;
    overlay.film = null; overlay.box.style.visibility = ''; document.documentElement.style.overflow = 'hidden';
    overlay.frame.contentWindow.focus(); toDisc('back', { ended: film.ended });
    return true;
  }
  document.addEventListener('ended', e => { if (overlay?.film?.shown && e.target instanceof HTMLVideoElement) overlay.film.ended = true; }, true);
  document.addEventListener('playing', e => { if (overlay?.film && e.target instanceof HTMLVideoElement) overlay.film.ended = false; }, true);

  // Jellyfin Media Player shows films in a window of its own behind the page, so there is no video element to ask.
  const desktop = window.api?.player;
  function followDesktop(player) {
    player.finished.connect(() => { if (overlay?.film?.shown && inPlayer()) overlay.film.ended = true; });
    player.playing.connect(() => { if (overlay?.film) overlay.film.ended = false; });
  }
  if (desktop) followDesktop(desktop); else window.apiPromise?.then(api => followDesktop(api.player)).catch(() => {});

  function close() {
    if (!overlay) return;
    const { box, back, scroll } = overlay;
    overlay = null; box.remove(); document.documentElement.style.overflow = scroll;
    back?.focus?.();
  }

  function open(id, button) {
    close();
    const box = document.createElement('div'), frame = document.createElement('iframe');
    box.id = 'discMenusOverlay';
    box.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:100000;background:#000';
    frame.style.cssText = 'width:100%;height:100%;border:0;display:block';
    frame.title = 'Disc menu';
    frame.allow = 'autoplay; fullscreen; picture-in-picture';
    // Jellyfin's own "start over" button skips the question about resuming.
    frame.src = `${player}?embed=1&itemId=${encodeURIComponent(id)}${button?.classList.contains('btnReplay') ? '&fresh=1' : ''}`;
    frame.addEventListener('load', () => frame.contentWindow?.focus());
    box.append(frame);
    overlay = { box, frame, back: button, scroll: document.documentElement.style.overflow };
    document.documentElement.style.overflow = 'hidden';
    document.body.append(box);
  }

  document.addEventListener('click', e => {
    if (bypass || !(e.target instanceof Element)) return;
    const button = e.target.closest('[data-action="play"], [data-action="resume"]');
    if (!button) return;
    const id = itemOf(button)?.replace(/-/g, '').toLowerCase();
    if (!id || !discs.has(id)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    open(id, button);
  }, true);

  addEventListener('message', e => {
    if (!overlay || e.origin !== location.origin || e.source !== overlay.frame.contentWindow) return;
    const button = overlay.back;
    if (e.data?.discMenus === 'close') close();
    if (e.data?.discMenus === 'film') playFilm(e.data);
    if (e.data?.discMenus === 'normal') {
      close(); bypass = true;
      try { button.click(); } finally { bypass = false; }
    }
  });

  // Jellyfin doesn't announce every change of page, so look at the address as well.
  let page = location.hash;
  function pageChanged() {
    if (location.hash === page) return;
    page = location.hash;
    if (!followFilm()) close();
    refresh();
  }
  addEventListener('hashchange', pageChanged);
  setInterval(pageChanged, 150);
  setInterval(refresh, 3000);
  refresh();
})();
