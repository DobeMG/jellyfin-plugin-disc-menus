#!/usr/bin/env python3
"""Plays a menu disc with a separate film in real Chrome, then uses Jellyfin's player buttons.
handover_test.py <server> <user.json> <screenshot folder>   Needs the "Bridge Film" test movie."""
import json, sys
from playwright.sync_api import sync_playwright
B, U, OUT = sys.argv[1], json.load(open(sys.argv[2])), sys.argv[3]
TOP = """() => { const v = document.querySelector('video'), f = document.fullscreenElement, a = document.activeElement;
  return { page: location.hash.split('?')[0], t: v && +v.currentTime.toFixed(1), paused: v?.paused, volume: v && +v.volume.toFixed(2), muted: v?.muted,
    full: f && (f.id || f.className || f.tagName), focus: a && (a.id || a.className || a.tagName), overlay: document.getElementById('discMenusOverlay')?.style.visibility ?? 'none' } }"""
HIT = """s => { const b = [...document.querySelectorAll(s)].find(b => b.offsetParent); if (!b) return 'no button'; const r = b.getBoundingClientRect(), e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return { x: r.x + r.width / 2, y: r.y + r.height / 2, hit: e && (b.contains(e) ? 'button' : e.tagName + '.' + (e.id || e.className)) } }"""
with sync_playwright() as p:
    b = p.chromium.launch(channel="chrome", headless=False, args=["--autoplay-policy=no-user-gesture-required"])
    for full in (False, True):
        print("=== full screen disc menu" if full else "=== normal window")
        c = b.new_context(viewport=None if full else {"width": 1280, "height": 720}); g = c.new_page()
        g.on("pageerror", lambda e: print("  page error:", str(e)[:200]))
        g.goto(B + "/web/"); g.locator("input[type=text]").first.fill(U["username"], timeout=60000); g.locator("input[type=password]").fill(U["password"]); g.keyboard.press("Enter")
        g.wait_for_function("location.hash.startsWith('#/home')", timeout=30000); g.wait_for_timeout(4000)
        id = g.evaluate("""async () => (await (await fetch('/Items?recursive=true&includeItemTypes=Movie', { headers: { Authorization: `MediaBrowser Token="${ApiClient.accessToken()}"` } })).json()).Items.find(i => i.Name.startsWith('Bridge')).Id""")
        g.evaluate("id => fetch(`/UserPlayedItems/${id}`, { method: 'DELETE', headers: { Authorization: `MediaBrowser Token=\"${ApiClient.accessToken()}\"` } })", id)
        g.evaluate("id => location.hash = '#/details?id=' + id", id); g.wait_for_timeout(5000)
        g.locator(".btnPlay.detailButton:visible").first.click(); g.wait_for_timeout(9000)
        if full: g.keyboard.press("f"); g.wait_for_timeout(1500)
        print("menu  ", g.evaluate(TOP))
        g.keyboard.press("Enter"); g.wait_for_timeout(6000)
        n = "full" if full else "window"
        def wake(): g.mouse.move(500, 300); g.mouse.move(560, 340, steps=5); g.wait_for_timeout(600)
        wake(); print("film  ", g.evaluate(TOP)); g.screenshot(path=f"{OUT}/{n}.png")
        g.keyboard.press("Space"); g.wait_for_timeout(500); print("keys  ", g.evaluate(TOP)); g.keyboard.press("Space"); g.wait_for_timeout(500)
        for name, sel in (("mute", ".buttonMute"), ("pause", ".btnPause"), ("settings", ".btnVideoOsdSettings")):
            wake(); h = g.evaluate(HIT, sel); print(f"{name:6}", h)
            if isinstance(h, dict): g.mouse.click(h["x"], h["y"]); g.wait_for_timeout(700); print("      ", g.evaluate(TOP))
            if name == "settings": g.screenshot(path=f"{OUT}/{n}-settings.png"); g.evaluate("history.back()"); g.wait_for_timeout(1000)  # closes the settings menu
        g.keyboard.press("Space"); g.wait_for_timeout(700); print("space ", g.evaluate(TOP))
        g.keyboard.press("ArrowDown"); g.wait_for_timeout(700); print("down  ", g.evaluate(TOP))
        wake(); print("arrow ", g.evaluate("() => { const e = document.elementFromPoint(30, 20), b = e?.closest('button, a'); return b && (b.getAttribute('aria-label') || b.title || b.className) }")); g.mouse.click(30, 20); g.wait_for_timeout(5000); print("back  ", g.evaluate(TOP)); g.screenshot(path=f"{OUT}/{n}-back.png")
        g.keyboard.press("Escape"); g.wait_for_timeout(2000); print("closed", g.evaluate(TOP))
        c.close()
    b.close()
