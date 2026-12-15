#!/usr/bin/env python3
"""Prints each movie's running time. With "refresh", first replaces all metadata.
runtime_test.py <server> <user.json> [refresh]"""
import json, sys, time, urllib.request
B = sys.argv[1]; U = json.load(open(sys.argv[2])); H = 'MediaBrowser Client="test", Device="test", DeviceId="rt", Version="1"'; tok = None
def call(m, p, body=None):
    h = {"Authorization": H + (f', Token="{tok}"' if tok else ""), "Content-Type": "application/json"}
    d = urllib.request.urlopen(urllib.request.Request(B + p, method=m, headers=h, data=None if body is None else json.dumps(body).encode()), timeout=30).read()
    return json.loads(d) if d[:1] in (b"{", b"[") else d
for _ in range(60):
    try: tok = call("POST", "/Users/AuthenticateByName", {"Username": U["username"], "Pw": U["password"]})["AccessToken"]; break
    except Exception: time.sleep(1)
movies = lambda: call("GET", "/Items?recursive=true&includeItemTypes=Movie")["Items"]
if "refresh" in sys.argv:
    for i in movies(): call("POST", f"/Items/{i['Id']}/Refresh?metadataRefreshMode=FullRefresh&replaceAllMetadata=true")
time.sleep(20)
for i in movies(): print(f"  {i['Name']:28} {i.get('RunTimeTicks', 0) / 1e7:8.3f} s")
