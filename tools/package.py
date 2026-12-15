#!/usr/bin/env python3
"""package.py <published-dir> <out-dir> <version> <targetAbi> <base-url> <manifest> <changelog>
Zips the plugin for Jellyfin's catalog and adds the version to manifest.json."""
import datetime, hashlib, json, os, sys, zipfile
src, out, version, abi, base, manifest, changelog = sys.argv[1:8]
now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
info = {"guid": "7c1f6a52-3e0b-4f0e-9d0a-5b8a1d2c4e61", "name": "Disc Menus", "category": "General", "owner": "DobeMG",
        "overview": "Interactive DVD menus in the browser",
        "description": "Plays DVD images (ISO files and VIDEO_TS folders) with their original menus, scene selection and special features."}
meta = {**info, "changelog": changelog, "targetAbi": abi, "timestamp": now, "version": version, "status": "Active", "autoUpdate": True,
        "assemblies": ["Jellyfin.Plugin.DiscMenus.dll"]}
os.makedirs(out, exist_ok=True)
name = f"disc-menus_{version}.zip"; path = os.path.join(out, name)
with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("meta.json", json.dumps(meta, indent=2))
    for doc in ("LICENSE", "NOTICE.md"): z.write(doc, doc)
    z.write(os.path.join(src, "Jellyfin.Plugin.DiscMenus.dll"), "Jellyfin.Plugin.DiscMenus.dll")
    for root, _, files in os.walk(os.path.join(src, "native")):
        for f in sorted(files):
            p = os.path.join(root, f); z.write(p, os.path.relpath(p, src).replace(os.sep, "/"))
md5 = hashlib.md5(open(path, "rb").read()).hexdigest()
old = json.load(open(manifest))[0]["versions"] if os.path.exists(manifest) else []
entry = {"version": version, "changelog": changelog, "targetAbi": abi, "sourceUrl": f"{base.rstrip('/')}/{name}", "checksum": md5, "timestamp": now}
versions = [entry] + [v for v in old if v["version"] != version]
versions.sort(key=lambda v: tuple(map(int, v["version"].split("."))), reverse=True)
with open(manifest, "w", newline="\n") as f: json.dump([{**info, "versions": versions}], f, indent=2); f.write("\n")
print(name, md5)
