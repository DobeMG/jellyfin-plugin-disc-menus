#!/usr/bin/env python3
"""Completes first-run setup on the throwaway test server and adds the test library."""
import json, time, urllib.request, urllib.parse, sys
B = sys.argv[1]; U = json.load(open(sys.argv[2])); H = 'MediaBrowser Client="test", Device="test", DeviceId="test", Version="1"'; tok = None
def call(m, p, body=None):
    h = {"Authorization": H + (f', Token="{tok}"' if tok else ""), "Content-Type": "application/json"}
    r = urllib.request.Request(B + p, method=m, headers=h, data=None if body is None else json.dumps(body).encode())
    d = urllib.request.urlopen(r, timeout=30).read(); return json.loads(d) if d[:1] in (b"{", b"[") else d
for _ in range(90):
    try:
        if call("GET", "/System/Info/Public").get("Version"): call("GET", "/Startup/User"); break
    except Exception: pass
    time.sleep(1)
call("POST", "/Startup/Configuration", {"UICulture": "en-US", "MetadataCountryCode": "US", "PreferredMetadataLanguage": "en"})
call("POST", "/Startup/User", {"Name": U["username"], "Password": U["password"]})
call("POST", "/Startup/RemoteAccess", {"EnableRemoteAccess": False, "EnableAutomaticPortMapping": False})
call("POST", "/Startup/Complete")
tok = call("POST", "/Users/AuthenticateByName", {"Username": U["username"], "Pw": U["password"]})["AccessToken"]
print("plugins:", [(p["Name"], p["Version"], p["Status"]) for p in call("GET", "/Plugins")])
q = urllib.parse.urlencode({"name": "Movies", "collectionType": "movies", "paths": "/media", "refreshLibrary": "true"})
call("POST", "/Library/VirtualFolders?" + q, {"LibraryOptions": {"EnableInternetProviders": False, "TypeOptions": [], "PathInfos": [{"Path": "/media"}]}})
for _ in range(60):
    d = call("GET", "/DiscMenus/Discs")
    if d: break
    time.sleep(1)
print("discs:", d)
s = call("POST", "/DiscMenus/Sessions?itemId=" + d[0]["id"]); print("opened:", s["state"]["end"], s["state"]["next"]["title"])
call("DELETE", "/DiscMenus/Sessions/" + s["session"])
