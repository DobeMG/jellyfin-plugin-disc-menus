# Disc Menus for Jellyfin

Plays DVD images (`.iso` files and `VIDEO_TS` folders) with their original menus, scene selection and special features, in the browser.

This is an early version. It has been tested with a home-made test DVD, not yet with a wide range of commercial discs.

## Install
Needs Jellyfin 12.4 or newer on Windows x64, Linux x64, or Linux ARM64 (such as 64-bit Raspberry Pi OS 12).

1. In Jellyfin, open **Dashboard → Plugins → Repositories** and add:

       https://raw.githubusercontent.com/DobeMG/jellyfin-plugin-disc-menus/main/manifest.json

2. Install **Disc Menus** from the catalog, then restart Jellyfin.
3. Reload Jellyfin in your browser (Ctrl+F5), open a DVD movie and press **Play**. Its disc menu opens on top of the page.

This works in web browsers and is made to work in Jellyfin Media Player 1.12 (its older browser gets WebM video). Other apps built on Jellyfin's web interface should work too. Native TV apps (Android TV, Roku, Apple TV) and iPhone/iPad keep their usual Play button. Blu-ray images and other movies also play as usual. All DVD images are listed at `http://<server>:8096/DiscMenus`.

The plugin adds its script to Jellyfin's web page as it is sent. It doesn't change Jellyfin's files, and removing the plugin removes it.

Jellyfin's scheduled plugin update installs new versions. Restart Jellyfin to start using them.

The plugin also corrects the running time of DVD images, which Jellyfin often shows as a minute or so. It does this at startup, once a day and whenever a movie is refreshed. Locked movies are left alone.

## A menu disc next to a separate film
If a movie's folder has a DVD image and an ordinary video file, the disc supplies the menus and extras, and the film plays from the video file in Jellyfin's own player. When the film ends or you go back, the disc menu returns. The film can be blanked in the image to save space.

    Example Movie (1982)
    ├── Example Movie (1982) - Film.mkv
    └── Example Movie (1982) - Menu.iso

Jellyfin shows these as one movie. Other file names work too if the folder holds only those two, but Jellyfin then lists them separately.

The disc's film is the title as long as the video file. In a blanked image it's the one with the same number of chapters, so keep the chapters when blanking. Scene selection uses the video file's chapters.

## Controls
- **Menus:** arrow keys and Enter, or the mouse.
- **Film:** the buttons match Jellyfin's player: chapters, skip, favorite, subtitles, audio, volume, speed, picture in picture and full screen. Keys: Space to pause, left/right to skip back 10 or forward 30 seconds, up/down for volume, Page Up/Down for chapters, Esc or M for the disc menu, F for full screen.
- **Subtitles:** the disc's own, chosen in its menu or in the player. They aren't shown in picture in picture.
- **Resume:** if you stopped partway, Play asks whether to resume or go to the disc menu. Jellyfin keeps your place and watched status by its own rules. Only the film counts, meaning the longest title on the disc.
- **Leave the disc:** Esc in a menu, or the arrow at the top left.

## Not supported yet
Blu-ray, encrypted discs, closed captions (line 21), buttons that appear inside films, camera angles, and iPhone/iPad browsers.

## How it works
- `native/discnav.c` runs the disc's navigation with libdvdnav. It reports menu clips, buttons and highlight graphics as JSON, and reads out titles.
- `plugin/` is the Jellyfin plugin. It runs one `discnav` per viewer, converts video with Jellyfin's ffmpeg and serves the API.
- `plugin/Web/` is the browser player. It only uses the API, so a TV app could do the same.

## Build a release
With Docker running: `tools/release.sh 0.2.0.0 "What changed"`. This builds, tests and packages into `dist/release`, and updates `manifest.json`. It doesn't publish anything.

## Licence
GPL-3.0. See `LICENSE`, and `NOTICE.md` for the libraries included.
