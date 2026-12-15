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
      if (r.ok) { discs = new Set((await r.json()).map(d => d.id)); token = now; loaded = Date.now(); }
    } catch { /* Play keeps working as usual. */ } finally { loading = false; }
  }

  function itemOf(button) {
    if (button.closest('#itemDetailPage, .itemDetailPage') && !button.closest('.card, .listItem')) {
      return new URLSearchParams(location.hash.split('?')[1] || '').get('id');
    }
    return button.closest('[data-id]')?.dataset.id || null;
  }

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
    box.style.cssText = 'position:fixed;inset:0;z-index:100000;background:#000';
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
    const id = itemOf(button)?.replaceAll('-', '').toLowerCase();
    if (!id || !discs.has(id)) return;
    e.preventDefault(); e.stopImmediatePropagation();
    open(id, button);
  }, true);

  addEventListener('message', e => {
    if (!overlay || e.origin !== location.origin || e.source !== overlay.frame.contentWindow) return;
    const button = overlay.back;
    if (e.data?.discMenus === 'close') close();
    if (e.data?.discMenus === 'normal') {
      close(); bypass = true;
      try { button.click(); } finally { bypass = false; }
    }
  });

  addEventListener('hashchange', () => { close(); refresh(); });
  setInterval(refresh, 3000);
  refresh();
})();
