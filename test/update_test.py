#!/usr/bin/env python3
"""Steps for checking catalog installs and updates: update_test.py <server> <user.json> <step> [arg]"""
import json, sys, time, urllib.request
B, U, step = sys.argv[1], json.load(open(sys.argv[2])), sys.argv[3]
H = 'MediaBrowser Client="test", Device="test", DeviceId="test", Version="1"'; tok = None
def call(m, p, body=None):
    h = {"Authorization": H + (f', Token="{tok}"' if tok else ""), "Content-Type": "application/json"}
    d = urllib.request.urlopen(urllib.request.Request(B + p, method=m, headers=h, data=None if body is None else json.dumps(body).encode()), timeout=60).read()
    return json.loads(d) if d[:1] in (b"{", b"[") else d
for _ in range(90):
    try: tok = call("POST", "/Users/AuthenticateByName", {"Username": U["username"], "Pw": U["password"]})["AccessToken"]; break
    except Exception: time.sleep(1)
def show(label): print(label, [(p["Version"], p["Status"]) for p in call("GET", "/Plugins") if p["Name"] == "Disc Menus"])
show("before:")
if step == "install":
    call("POST", "/Repositories", call("GET", "/Repositories") + [{"Name": "Disc Menus", "Url": sys.argv[4], "Enabled": True}])
    print("catalog:", [(p["name"], [v["version"] for v in p["versions"]]) for p in call("GET", "/Packages") if p["name"] == "Disc Menus"])
    call("POST", "/Packages/Installed/Disc%20Menus"); time.sleep(8); show("after install:")
elif step == "update":
    t = next(t for t in call("GET", "/ScheduledTasks") if t["Key"] == "PluginUpdates")
    print("task:", t["Name"], [(x["Type"], round(x.get("IntervalTicks", 0) / 36e9)) for x in t["Triggers"]])
    call("POST", "/ScheduledTasks/Running/" + t["Id"]); time.sleep(10); show("after update task:")
elif step == "play":
    d = call("GET", "/DiscMenus/Discs"); s = call("POST", "/DiscMenus/Sessions?itemId=" + d[0]["id"]); r = call("POST", f"/DiscMenus/Sessions/{s['session']}/Finish")
    print("menu:", r["state"]["end"], "buttons", len(r["state"]["segments"][0]["menus"][0]["buttons"])); call("DELETE", "/DiscMenus/Sessions/" + s["session"])
