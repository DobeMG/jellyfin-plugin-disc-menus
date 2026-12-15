#!/usr/bin/env python3
"""Drives discnav through the test disc and checks each state."""
import json, subprocess, sys, tempfile, os
EXE, ISO = sys.argv[1:3]
tmp = tempfile.mkdtemp()
p = subprocess.Popen([EXE, "menu", ISO, tmp], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=open(tmp + "/log", "w"), text=True)
def brief(s): return {k: v for k, v in s.items() if k != "segments"} | {"segs": [(g["duration"], g["hold"], [(m["at"], len(m["buttons"]), bool(m["spu"])) for m in g["menus"]]) for g in s.get("segments", [])]}
def get(label):
    s = json.loads(p.stdout.readline()); print(label, "->", json.dumps(brief(s))); return s
def cmd(c): p.stdin.write(c + "\n"); p.stdin.flush(); return get(c)
def press(s, b): m = s["segments"][-1]["menus"][-1]; return cmd(f"activate {m['id']} {b}")
def ok(c, w): assert c, w
s = get("start"); ok(s["end"] == "title" and s["next"]["title"] == 1, "intro first")
root = cmd("finish"); ok(root["end"] == "loop" and len(root["segments"][0]["menus"][0]["buttons"]) == 3, "root menu loops")
ex = press(root, 3); ok(ex["end"] == "still" and len(ex["segments"][-1]["menus"][-1]["buttons"]) == 3, "extras submenu")
t = press(ex, 2); ok(t["end"] == "title" and 5 < t["next"]["duration"] < 7, "trailer")
ex = cmd("finish"); ok(ex["end"] == "still", "back to extras submenu")
root = press(ex, 3); ok(root["end"] == "loop", "back to main menu")
sc = press(root, 2); ok(len(sc["segments"][-1]["menus"][-1]["buttons"]) == 5, "scenes")
t = press(sc, 3); ok(t["next"]["part"] == 3 and abs(t["next"]["start"] - 30) < 1, "chapter 3"); ok([a["lang"] for a in t["next"]["audio"]] == ["en", "fr"], "audio languages"); ok([a["lang"] for a in t["next"]["subtitles"]] == ["en", "fr"], "subtitle languages")
root = cmd("menu root 40000"); ok(root["end"] == "loop", "menu key")
t = press(root, 1); ok(t["next"]["part"] == 1 and t["next"]["start"] < 1 and len(t["next"]["chapters"]) == 4, "play movie")
cmd("quit") if False else p.stdin.write("quit\n"); p.stdin.close(); p.wait(5)
n = t["next"]
for start, want in ((0, 60), (40000, 20)):
    d = subprocess.run([EXE, "dump", ISO, str(n["title"]), str(n["pgcn"]), "1", str(start)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    subs = [l.split(" ")[1:3] for l in d.stderr.decode("latin-1").splitlines() if l.startswith("@spu ")]; clutlines = [l[6:] for l in d.stderr.decode("latin-1").splitlines() if l.startswith("@clut ")]; d = d.stdout
    en = [float(a) for s, a in subs if s == "0"]; print("subtitles", len(subs), "english at", en[:4]); ok(len(en) >= want // 5 - 1, "subtitles found")
    ok(all(l.startswith("ffffff000000") for l in clutlines), "subtitle colours")
    ok(all(abs((a + start / 1000 - 1 + 2.5) % 5 - 2.5) < 0.7 for a in en), "subtitle times")
    open(tmp + "/d.vob", "wb").write(d)
    got = float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", tmp + "/d.vob"]))
    print("dump", start, len(d), got); ok(abs(got - want) < 2, "dump length")
print("ALL OK", os.listdir(tmp))
