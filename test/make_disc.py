#!/usr/bin/env python3
"""Builds test/media/Harbor Test Disc.iso: a small DVD with animated menus, submenus, chapters and extras."""
import os, subprocess, shutil, sys
from PIL import Image, ImageDraw, ImageFont
os.environ["VIDEO_FORMAT"] = "NTSC"
# python3 make_disc.py blank ->  "Menu Only Disc.iso": the film is blanked to 4 seconds but keeps its chapters, and
#                                "Menu Only Film.mkv" holds the real one
# python3 make_disc.py long  ->  "Long Menu Disc.iso" with a 60 s interlaced main menu, like many commercial discs
LONG = "long" in sys.argv; BLANK = "blank" in sys.argv
T = "/tmp/disc"; shutil.rmtree(T, True); os.makedirs(T); os.chdir(T)
F = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
def run(*a, **k): subprocess.run(a, check=True, **k)
def ff(*a): run("ffmpeg", "-v", "error", "-y", *a)

def film(name, label, secs, color, freqs):
    """Coloured film with a burnt-in timer; one AC3 track per frequency."""
    a = ["-f", "lavfi", "-i", f"color={color}:s=720x480:r=30000/1001:d={secs}"]
    for f in freqs: a += ["-f", "lavfi", "-i", f"sine=f={f}:r=48000:d={secs}"]
    vf = f"drawtext=fontfile={F}:text='{label}':fontsize=44:fontcolor=white:x=60:y=180,drawtext=fontfile={F}:text='%{{pts\\:hms}}':fontsize=36:fontcolor=yellow:x=60:y=260"
    a += ["-vf", vf, "-map", "0:v"]
    for i in range(len(freqs)): a += ["-map", f"{i+1}:a"]
    ff(*a, "-target", "ntsc-dvd", "-aspect", "16:9", "-b:v", "2500k", name)

BTN = {}
def menu(name, title, buttons, secs):
    """buttons: (id, text, x, y, up, down, left, right)"""
    vis = [f"drawtext=fontfile={F}:text='{title}':fontsize=40:fontcolor=white:x=60:y=50"]
    for b in buttons: vis.append(f"drawtext=fontfile={F}:text='{b[1]}':fontsize=28:fontcolor=white:x={b[2]+14}:y={b[3]+10}")
    src = f"testsrc2=s=720x480:r=30000/1001:d={secs},eq=brightness=-0.35:saturation=0.5" if secs > 1.5 else f"color=0x203040:s=720x480:r=30000/1001:d={secs}"
    ff("-f", "lavfi", "-i", src, "-f", "lavfi", "-i", f"sine=f=330:beep_factor=3:r=48000:d={secs}",
       "-vf", ",".join(vis), "-target", "ntsc-dvd", "-aspect", "16:9", "-b:v", "3000k", *(["-flags", "+ildct+ilme", "-top", "1"] if LONG else []), f"{name}.raw.mpg")
    for state, col in (("hi", (255, 200, 0, 255)), ("sel", (255, 60, 60, 255))):
        im = Image.new("RGBA", (720, 480), (0, 0, 0, 0)); d = ImageDraw.Draw(im)
        for b in buttons: d.rectangle((b[2], b[3], b[2] + 299, b[3] + 51), outline=col, width=4)
        im.quantize(4).save(f"{name}.{state}.png") if False else im.save(f"{name}.{state}.png")
    x = "".join(f'<button name="{b[0]}" x0="{b[2]}" y0="{b[3]}" x1="{b[2]+300}" y1="{b[3]+52}" up="{b[4]}" down="{b[5]}" left="{b[6]}" right="{b[7]}"/>' for b in buttons)
    open(f"{name}.xml", "w").write(f'<subpictures><stream><spu start="00:00:00.00" force="yes" highlight="{name}.hi.png" select="{name}.sel.png">{x}</spu></stream></subpictures>')
    with open(f"{name}.raw.mpg", "rb") as i, open(f"{name}.mpg", "wb") as o: run("spumux", f"{name}.xml", stdin=i, stdout=o)

film("intro.mpg", "INTRO LOGO", 3, "0x400040", [220])
film("main.mpg", "MAIN FEATURE", 60, "0x103050", [440, 880])
film("ex1.mpg", "MAKING OF", 8, "0x105020", [550])
film("ex2.mpg", "TRAILER", 6, "0x502010", [660])
def subtitles(name, label, stream):
    """Adds a subtitle every 5 seconds, each visible for 3 seconds from x:01."""
    items = ""
    for i, t in enumerate(range(1, 58, 5)):
        im = Image.new("RGBA", (720, 480), (0, 0, 0, 0)); d = ImageDraw.Draw(im); d.fontmode = "1"
        text = f"{label} {t}-{t + 3}"; f = ImageFont.truetype(F, 30)
        for dx, dy in ((-2, 0), (2, 0), (0, -2), (0, 2)): d.text((250 + dx, 410 + dy), text, font=f, fill=(0, 0, 0, 255))
        d.text((250, 410), text, font=f, fill=(255, 255, 255, 255)); im.save(f"s{stream}_{i}.png")
        items += f'<spu start="00:00:{t:02d}.00" end="00:00:{t + 3:02d}.00" image="s{stream}_{i}.png"/>'
    open("s.xml", "w").write(f"<subpictures><stream>{items}</stream></subpictures>")
    with open(name, "rb") as i, open("t.mpg", "wb") as o: run("spumux", "-s", str(stream), "s.xml", stdin=i, stdout=o)
    os.replace("t.mpg", name)
if BLANK:
    film("film.mpg", "FILM FROM MKV", 60, "0x305010", [440, 880])
    open("ch.txt", "w").write(";FFMETADATA1\n" + "".join(f"[CHAPTER]\nTIMEBASE=1/1\nSTART={a}\nEND={a + 15}\n" for a in (0, 15, 30, 45)))
    ff("-i", "film.mpg", "-i", "ch.txt", "-map", "0:v", "-map", "0:a", "-map_metadata", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
       "-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=fre", "/work/test/media/Menu Only Film.mkv")
    film("main.mpg", "BLANKED", 4, "0x000000", [440, 880])
else: subtitles("main.mpg", "English", 0); subtitles("main.mpg", "French", 1)
menu("root", "THE LONG HARBOR", [
    ("play", "Play movie", 60, 130, "extras", "scenes", "play", "play"),
    ("scenes", "Scene selection", 60, 200, "play", "extras", "scenes", "scenes"),
    ("extras", "Special features", 60, 270, "scenes", "play", "extras", "extras")], 60 if LONG else 6)
menu("scenes", "SCENES", [
    ("s1", "1 Arrival", 40, 130, "back", "s3", "s1", "s2"), ("s2", "2 The pier", 370, 130, "back", "s4", "s1", "s2"),
    ("s3", "3 Storm", 40, 210, "s1", "back", "s3", "s4"), ("s4", "4 Return", 370, 210, "s2", "back", "s3", "s4"),
    ("back", "Main menu", 40, 340, "s3", "s1", "back", "back")], 1)
menu("extras", "SPECIAL FEATURES", [
    ("e1", "Making of", 60, 130, "back", "e2", "e1", "e1"), ("e2", "Trailer", 60, 200, "e1", "back", "e2", "e2"),
    ("back", "Main menu", 60, 340, "e2", "e1", "back", "back")], 1)
open("disc.xml", "w").write("""<dvdauthor dest="dvd" jumppad="yes">
<vmgm><fpc>jump title 1;</fpc><menus><video format="ntsc" aspect="16:9" widescreen="nopanscan"/>
 <pgc entry="title"><vob file="root.mpg"/><button name="play">jump titleset 2 title 1;</button><button name="scenes">jump menu 2;</button><button name="extras">jump menu 3;</button><post>jump menu 1;</post></pgc>
 <pgc><vob file="scenes.mpg" pause="inf"/><button name="s1">jump titleset 2 title 1 chapter 1;</button><button name="s2">jump titleset 2 title 1 chapter 2;</button><button name="s3">jump titleset 2 title 1 chapter 3;</button><button name="s4">{subtitle=65; jump titleset 2 title 1 chapter 4;}</button><button name="back">jump menu 1;</button></pgc>
 <pgc><vob file="extras.mpg" pause="inf"/><button name="e1">jump titleset 3 title 1;</button><button name="e2">jump titleset 3 title 2;</button><button name="back">jump menu 1;</button></pgc>
</menus></vmgm>
<titleset><titles><video format="ntsc" aspect="16:9"/><pgc><vob file="intro.mpg"/><post>call vmgm menu 1;</post></pgc></titles></titleset>
<titleset><menus><pgc entry="root"><pre>jump vmgm menu 1;</pre></pgc></menus><titles><video format="ntsc" aspect="16:9"/><audio lang="en"/><audio lang="fr"/><subpicture lang="en"/><subpicture lang="fr"/>
 <pgc><vob file="main.mpg" chapters="CHAPTERS"/><post>call vmgm menu 1;</post></pgc></titles></titleset>
<titleset><menus><pgc entry="root"><pre>jump vmgm menu 3;</pre></pgc></menus><titles><video format="ntsc" aspect="16:9"/><pgc><vob file="ex1.mpg"/><post>call vmgm menu 3;</post></pgc><pgc><vob file="ex2.mpg"/><post>call vmgm menu 3;</post></pgc></titles></titleset>
</dvdauthor>""".replace("CHAPTERS", "0,0:01,0:02,0:03" if BLANK else "0,0:15,0:30,0:45"))
run("dvdauthor", "-x", "disc.xml")
os.makedirs("/work/test/media", exist_ok=True)
run("genisoimage", "-quiet", "-dvd-video", "-V", "HARBOR", "-o", f"/work/test/media/{'Long Menu' if LONG else 'Menu Only' if BLANK else 'Harbor Test'} Disc.iso", "dvd")
