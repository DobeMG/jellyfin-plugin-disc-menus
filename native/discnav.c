/*
 * discnav - runs a DVD's navigation program for the Disc Menus Jellyfin plugin.
 * SPDX-License-Identifier: GPL-2.0-or-later
 *
 * discnav menu <disc> <outdir> [lang]
 *     Interactive. Prints one JSON state per line, then reads one command per line:
 *       activate <menuId> <button>   press a button (1-based)
 *       advance                      leave a timed still / clip that has no buttons
 *       finish                       the current title played to its end
 *       menu <root|title|chapter|audio|subtitle> [ms]   menu key, pressed at ms in the title
 *       part <title> <part>          jump to a chapter
 *       quit
 * discnav dump <disc> <title> <pgcn> <pgn> <startMs>
 *     Writes one program chain to stdout as an MPEG program stream.
 * discnav titles <disc>
 *     Prints each title's number, length in seconds and number of chapters.
 *
 * The VM runs ahead of the viewer: it collects menu clips until the disc waits (a still),
 * repeats itself (a loop) or starts a title, then stops until the next command.
 */
#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>
#include <stdarg.h>
#include <inttypes.h>
#include <fcntl.h>
#ifdef _WIN32
#include <windows.h>
#include <shellapi.h>
#include <io.h>
#else
#include <unistd.h>
#endif
#include <dvdnav/dvdnav.h>
#include <dvdread/ifo_types.h>

#define BLOCK 2048
#define MAX_SEGS 64
#define MAX_MENUS 256
#define MAX_SPUS 256
#define MAX_STATE_BYTES (512u * 1024 * 1024)

typedef struct { int id; uint32_t start, end; double hold; } seg_t;
typedef struct { int id, seg, spu; uint32_t at; pci_t pci; } menu_t;
typedef struct { int id, seg, stream; uint32_t at; } spu_t;
typedef struct { uint32_t vob, cell, lbn; int dom, pgcn, vts, seg; uint32_t ptm; } seen_t;

static dvdnav_t *nav;
static FILE *out;                 /* protocol stream; library chatter goes to stderr */
static const char *outdir;
static uint8_t block[BLOCK];
static int pushed, ev, evlen;
static uint32_t clut[16];
static int spu_wide = -1, cur_vts;
static int scrambled;             /* encrypted packs seen in this state */

static seg_t segs[MAX_SEGS]; static int nsegs;
static menu_t menus[MAX_MENUS]; static int nmenus;
static spu_t spus[MAX_SPUS]; static int nspus;
static seen_t *seen; static int nseen, capseen;
static int next_id = 1;

/* Subpicture reassembly, one buffer per stream. */
static struct { uint8_t data[65536 + BLOCK]; int have, want; uint32_t pts; } sp[32];

static int fetch(void) {
  if (pushed) { pushed = 0; return 1; }
  return dvdnav_get_next_block(nav, block, &ev, &evlen) == DVDNAV_STATUS_OK;
}

static void jstr(const char *s) {
  fputc('"', out);
  for (; s && *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') fprintf(out, "\\%c", c);
    else if (c < 0x20 || c > 0x7e) fprintf(out, "\\u%04x", c);
    else fputc(c, out);
  }
  fputc('"', out);
}

static void fail(const char *what) {
  fprintf(out, "{\"type\":\"error\",\"message\":"); jstr(what); fprintf(out, "}\n"); fflush(out);
}

static FILE *open_out(const char *kind, int id, const char *ext) {
  char p[4096];
  snprintf(p, sizeof p, "%s/%s%d.%s", outdir, kind, id, ext);
#ifdef _WIN32
  wchar_t w[4096];
  if (!MultiByteToWideChar(CP_UTF8, 0, p, -1, w, 4096)) return NULL;
  return _wfopen(w, L"wb");
#else
  return fopen(p, "wb");
#endif
}

/* ---- subpictures ------------------------------------------------------- */

static uint8_t pixels[576][720];

static unsigned nib(const uint8_t *d, int size, int *pos) {
  int b = *pos >> 1; unsigned v;
  if (b >= size) { (*pos)++; return 0; }
  v = (*pos & 1) ? (d[b] & 15) : (d[b] >> 4);
  (*pos)++;
  return v;
}

static void decode_field(const uint8_t *d, int size, int off, int x0, int x1, int y, int y1) {
  int pos = off * 2;
  for (; y <= y1; y += 2) {
    int x = x0;
    while (x <= x1) {
      unsigned v = nib(d, size, &pos);
      if (v < 0x4) { v = v << 4 | nib(d, size, &pos);
        if (v < 0x10) { v = v << 4 | nib(d, size, &pos);
          if (v < 0x40) v = v << 4 | nib(d, size, &pos); } }
      int run = v >> 2, col = v & 3;
      if (!run || run > x1 - x + 1) run = x1 - x + 1;
      while (run--) { if (x < 720 && y < 576) pixels[y][x] = (uint8_t)col; x++; }
    }
    pos = (pos + 1) & ~1;
    if (pos / 2 >= size) return;
  }
}

static void clut_rgb(uint32_t c, int *rgb) {
  double y = 1.164 * ((int)((c >> 16) & 255) - 16), cr = (int)((c >> 8) & 255) - 128, cb = (int)(c & 255) - 128;
  double v[3] = { y + 1.596 * cr, y - 0.813 * cr - 0.391 * cb, y + 2.018 * cb };
  for (int k = 0; k < 3; k++) rgb[k] = v[k] < 0 ? 0 : v[k] > 255 ? 255 : (int)(v[k] + .5);
}

/* Colours are r,g,b,a with a in 0..15, for pixel values 0..3. */
static void print_colors(uint32_t v) {
  fputc('[', out);
  for (int i = 0; i < 4; i++) {
    int c[3]; clut_rgb(clut[(v >> (16 + 4 * i)) & 15], c);
    fprintf(out, "%s[%d,%d,%d,", i ? "," : "", c[0], c[1], c[2]);
    fprintf(out, "%d]", (int)((v >> (4 * i)) & 15));
  }
  fputc(']', out);
}

static uint32_t spu_colors[MAX_SPUS];

/* Decodes one subpicture unit to a 720x576 map of 2-bit pixels, 0xff = outside. */
static void finish_spu(int stream) {
  const uint8_t *d = sp[stream].data; int size = sp[stream].want;
  if (nspus >= MAX_SPUS || !nsegs || size < 8) return;
  int ctrl = d[2] << 8 | d[3], x0 = 0, x1 = -1, y0 = 0, y1 = -1, f0 = -1, f1 = -1;
  uint32_t col = 0, con = 0;
  while (ctrl + 4 <= size) {
    int nextc = d[ctrl + 2] << 8 | d[ctrl + 3], p = ctrl + 4, done = 0;
    while (p < size && !done) {
      switch (d[p++]) {
        case 0: case 1: case 2: break;
        case 3: if (p + 2 > size) { done = 1; break; } col = d[p] << 8 | d[p + 1]; p += 2; break;
        case 4: if (p + 2 > size) { done = 1; break; } con = d[p] << 8 | d[p + 1]; p += 2; break;
        case 5: if (p + 6 > size) { done = 1; break; }
          x0 = d[p] << 4 | d[p + 1] >> 4; x1 = (d[p + 1] & 15) << 8 | d[p + 2];
          y0 = d[p + 3] << 4 | d[p + 4] >> 4; y1 = (d[p + 4] & 15) << 8 | d[p + 5]; p += 6; break;
        case 6: if (p + 4 > size) { done = 1; break; }
          f0 = d[p] << 8 | d[p + 1]; f1 = d[p + 2] << 8 | d[p + 3]; p += 4; break;
        default: done = 1;
      }
    }
    if (nextc <= ctrl) break;
    ctrl = nextc;
  }
  if (f0 < 0 || x1 < x0 || y1 < y0) return;
  memset(pixels, 0xff, sizeof pixels);
  decode_field(d, size, f0, x0, x1, y0, y1);
  decode_field(d, size, f1, x0, x1, y0 + 1, y1);
  int id = next_id++;
  FILE *f = open_out("spu", id, "bin");
  if (!f) return;
  fwrite(pixels, 1, sizeof pixels, f); fclose(f);
  spu_colors[nspus] = col << 16 | con;
  spus[nspus++] = (spu_t){ id, nsegs - 1, stream, sp[stream].pts };
}

/* ---- subtitles while dumping a title ------------------------------------ */

static double vobu_at;            /* where the current VOBU starts in the output, in seconds */
static uint32_t vobu_ptm;         /* the same moment on the disc's own clock */
static double spu_at[32];

static uint32_t pes_pts(const uint8_t *t) {
  return (uint32_t)((uint64_t)(t[0] >> 1 & 7) << 30 | (uint32_t)t[1] << 22 | (uint32_t)(t[2] >> 1) << 15 | (uint32_t)t[3] << 7 | t[4] >> 1);
}

/* Sound is stored next to slightly later pictures, so a jump lands on sound from before its first
 * picture. True for those packs; leaving them out makes sound and picture start together. */
static int early_audio(const uint8_t *b, uint32_t start) {
  static uint8_t ready[256];
  int p = 14 + (b[13] & 7);
  if (b[p] || b[p + 1] || b[p + 2] != 1 || p + 9 + b[p + 8] >= BLOCK) return 0;
  int id = b[p + 3];
  if (id == 0xbd) id = b[p + 9 + b[p + 8]];
  else if (id < 0xc0 || id > 0xdf) return 0;
  if (id < 0x80 || id > 0xdf || ready[id]) return 0;
  if (vobu_at > 2 || ((b[p + 7] & 0x80) && (int32_t)(pes_pts(b + p + 9) - start) >= 0)) ready[id] = 1;
  return !ready[id];
}

static void print_clut(void);

/* Prints "@spu <stream> <seconds> <base64>" in one write, so it can't mix with library messages. */
static void print_spu(int s) {
  static const char b64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  static char line[65536 * 4 / 3 + 64];
  print_clut();
  const uint8_t *d = sp[s].data; int n = sp[s].want, p = snprintf(line, 64, "@spu %d %.3f ", s, spu_at[s]);
  for (int i = 0; i < n; i += 3) {
    uint32_t v = d[i] << 16 | (i + 1 < n ? d[i + 1] << 8 : 0) | (i + 2 < n ? d[i + 2] : 0);
    line[p++] = b64[v >> 18]; line[p++] = b64[v >> 12 & 63];
    line[p++] = i + 1 < n ? b64[v >> 6 & 63] : '='; line[p++] = i + 2 < n ? b64[v & 63] : '=';
  }
  line[p++] = '\n';
  fwrite(line, 1, p, stderr);
}

static void print_clut(void) {
  static uint32_t last[16]; static int printed;
  if (printed && !memcmp(last, clut, sizeof clut)) return;
  memcpy(last, clut, sizeof clut); printed = 1;
  char line[256]; int p = snprintf(line, sizeof line, "@clut "), c[3];
  for (int i = 0; i < 16; i++) { clut_rgb(clut[i], c); p += snprintf(line + p, sizeof line - p, "%02x%02x%02x", c[0], c[1], c[2]); }
  line[p++] = '\n';
  fwrite(line, 1, p, stderr);
}

static void (*on_spu)(int) = finish_spu;

static void scan_spu(const uint8_t *b) {
  int p = 14 + (b[13] & 7);
  while (p + 9 < BLOCK && !b[p] && !b[p + 1] && b[p + 2] == 1) {
    int len = b[p + 4] << 8 | b[p + 5], end = p + 6 + len;
    if (end > BLOCK) return;
    if (b[p + 3] == 0xbd) {
      int q = p + 9 + b[p + 8];
      if (q < end && (b[q] & 0xe0) == 0x20) {
        int s = b[q] & 31, n = end - q - 1;
        if (b[p + 7] & 0x80) {
          sp[s].pts = pes_pts(b + p + 9);
          spu_at[s] = vobu_at + (int32_t)(sp[s].pts - vobu_ptm) / 90000.0;
          sp[s].have = 0; sp[s].want = n >= 2 ? b[q + 1] << 8 | b[q + 2] : 0;
        }
        if (sp[s].want && sp[s].have + n <= (int)sizeof sp[s].data) {
          memcpy(sp[s].data + sp[s].have, b + q + 1, n); sp[s].have += n;
          if (sp[s].have >= sp[s].want) { on_spu(s); sp[s].want = 0; }
        }
      }
    }
    p = end;
  }
}

/* ---- state ------------------------------------------------------------- */

static const char *lang2(uint16_t l, char *b) {
  b[0] = l >> 8; b[1] = l & 255; b[2] = 0;
  if (b[0] < 'a' || b[0] > 'z' || b[1] < 'a' || b[1] > 'z') b[0] = 0;
  return b;
}

static void print_title(void) {
  int32_t t = 0, part = 0, pt = 0, pgcn = 0, pgn = 0; char lb[3];
  uint64_t *times = NULL, dur = 0;
  dvdnav_current_title_info(nav, &t, &part);
  dvdnav_current_title_program(nav, &pt, &pgcn, &pgn);
  int64_t now = dvdnav_get_current_time(nav);
  uint32_t n = t > 0 ? dvdnav_describe_title_chapters(nav, t, &times, &dur) : 0;
  fprintf(out, "{\"title\":%d,\"part\":%d,\"pgcn\":%d,\"pgn\":%d,\"start\":%.3f,\"duration\":%.3f,\"wide\":%s,\"chapters\":[0",
          t ? t : pt, part, pgcn, pgn, now > 0 ? now / 90000.0 : 0, dur / 90000.0, dvdnav_get_video_aspect(nav) == 3 ? "true" : "false");
  for (uint32_t i = 0; i + 1 < n; i++) fprintf(out, ",%.3f", times[i] / 90000.0);
  free(times);
  fprintf(out, "],\"activeAudio\":%d,\"audio\":[", dvdnav_get_active_audio_stream(nav));
  for (int i = 0, first = 1; i < 8; i++) {
    int8_t phys = dvdnav_get_audio_logical_stream(nav, i);
    audio_attr_t a;
    if (phys < 0 || dvdnav_get_audio_attr(nav, i, &a) != DVDNAV_STATUS_OK) continue;
    int base = a.audio_format == 0 ? 0x80 : a.audio_format == 6 ? 0x88 : a.audio_format == 4 ? 0xa0 : 0x1c0;
    fprintf(out, "%s{\"physical\":%d,\"streamId\":%d,\"channels\":%d,\"lang\":", first ? "" : ",", phys, base + phys, a.channels + 1);
    jstr(a.lang_type ? lang2(a.lang_code, lb) : ""); fputc('}', out); first = 0;
  }
  fprintf(out, "],\"activeSubtitle\":%d,\"subtitles\":[", dvdnav_get_active_spu_stream(nav));
  for (int i = 0, first = 1; i < 32; i++) {
    int8_t phys = dvdnav_get_spu_logical_stream(nav, i);
    subp_attr_t a;
    if (phys < 0 || dvdnav_get_spu_attr(nav, i, &a) != DVDNAV_STATUS_OK) continue;
    fprintf(out, "%s{\"physical\":%d,\"kind\":%d,\"lang\":", first ? "" : ",", phys, a.code_extension);
    jstr(a.type == 1 ? lang2(a.lang_code, lb) : ""); fputc('}', out); first = 0;
  }
  fprintf(out, "]}");
}

static double secs(uint32_t a, uint32_t b) { return (int32_t)(b - a) / 90000.0; }

static void print_state(const char *end, int loop_seg, double loop_at) {
  uint32_t w = 720, h = 480;
  dvdnav_get_video_resolution(nav, &w, &h);
  int cur = 0; dvdnav_get_current_highlight(nav, &cur);
  fprintf(out, "{\"type\":\"state\",\"end\":\"%s\",\"loopSegment\":%d,\"loopAt\":%.3f,\"selected\":%d,\"width\":%u,\"height\":%u,\"wide\":%s,\"encrypted\":%s,\"segments\":[",
          end, loop_seg, loop_at, cur, w, h, dvdnav_get_video_aspect(nav) == 3 ? "true" : "false", scrambled ? "true" : "false");
  for (int s = 0; s < nsegs; s++) {
    fprintf(out, "%s{\"id\":%d,\"duration\":%.3f,\"hold\":%.1f,\"menus\":[", s ? "," : "", segs[s].id, secs(segs[s].start, segs[s].end), segs[s].hold);
    int first = 1;
    for (int m = 0; m < nmenus; m++) {
      if (menus[m].seg != s) continue;
      const hli_t *hl = &menus[m].pci.hli;
      double at = secs(segs[s].start, menus[m].at);
      fprintf(out, "%s{\"id\":%d,\"at\":%.3f,\"forceSelect\":%d,\"spu\":", first ? "" : ",", menus[m].id, at > 0 ? at : 0, hl->hl_gi.fosl_btnn & 63);
      first = 0;
      /* Newest subpicture shown by the time the buttons appear, else the first one after. */
      int pick = -1, want = spu_wide >= 0 ? spu_wide & 31 : -1;
      for (int pass = 0; pass < 2 && pick < 0; pass++, want = -1)
        for (int i = 0; i < nspus; i++) {
          if (want >= 0 && spus[i].stream != want) continue;
          if (spus[i].seg > s && pick >= 0) break;
          if (pick >= 0 && spus[i].seg == s && secs(menus[m].at, spus[i].at) > 0.1) break;
          pick = i;
        }
      if (pick >= 0) { fprintf(out, "{\"id\":%d,\"colors\":", spus[pick].id); print_colors(spu_colors[pick]); fputc('}', out); }
      else fprintf(out, "null");
      fprintf(out, ",\"buttons\":[");
      int max = hl->hl_gi.btn_ns & 63; if (max > 36) max = 36;
      for (int b = 0; b < max; b++) {
        const btni_t *bt = &hl->btnit[b];
        fprintf(out, "%s{\"x\":%d,\"y\":%d,\"x2\":%d,\"y2\":%d,\"up\":%d,\"down\":%d,\"left\":%d,\"right\":%d,\"auto\":%s,\"select\":",
                b ? "," : "", bt->x_start, bt->y_start, bt->x_end, bt->y_end, bt->up, bt->down, bt->left, bt->right, bt->auto_action_mode ? "true" : "false");
        if (bt->btn_coln) { print_colors(hl->btn_colit.btn_coli[bt->btn_coln - 1][0]); fprintf(out, ",\"action\":"); print_colors(hl->btn_colit.btn_coli[bt->btn_coln - 1][1]); }
        else fprintf(out, "null,\"action\":null");
        fputc('}', out);
      }
      fprintf(out, "]}");
    }
    fprintf(out, "]}");
  }
  fprintf(out, "],\"next\":");
  if (!strcmp(end, "title")) print_title(); else fprintf(out, "null");
  fprintf(out, "}\n"); fflush(out);
}

static void gather(void) {
  FILE *f = NULL; size_t bytes = 0; int split = 1; uint32_t expect = 0;
  nsegs = nmenus = nspus = nseen = scrambled = 0;
  memset(sp, 0, sizeof sp);
  for (;;) {
    if (!fetch()) {
      if (f) fclose(f);
      /* A menu-only disc has the film's video removed, but the disc still says which chapter was chosen. */
      if (dvdnav_is_domain_vts(nav)) {
        fprintf(stderr, "No video at the start of this title: %s\n", dvdnav_err_to_string(nav));
        print_state("title", -1, 0);
      } else fail(dvdnav_err_to_string(nav));
      return;
    }
    switch (ev) {
      case DVDNAV_NAV_PACKET: {
        if (dvdnav_is_domain_vts(nav)) { pushed = 1; if (f) fclose(f); print_state("title", -1, 0); return; }
        pci_t *pci = dvdnav_get_current_nav_pci(nav);
        int32_t t = 0, pgcn = 0, pgn = 0; dvdnav_current_title_program(nav, &t, &pgcn, &pgn);
        int dom = dvdnav_is_domain_vmgm(nav) ? 1 : dvdnav_is_domain_vtsm(nav) ? 2 : 3;
        for (int i = 0; i < nseen; i++)
          if (seen[i].lbn == pci->pci_gi.nv_pck_lbn && seen[i].dom == dom && seen[i].vts == cur_vts && seen[i].pgcn == pgcn) {
            pushed = 1; if (f) fclose(f);
            print_state("loop", seen[i].seg, secs(segs[seen[i].seg].start, seen[i].ptm)); return;
          }
        uint32_t s = pci->pci_gi.vobu_s_ptm;
        if (split || s != expect || !f) {
          if (f) fclose(f);
          if (nsegs >= MAX_SEGS) { fail("The menu has too many clips"); return; }
          segs[nsegs] = (seg_t){ next_id++, s, s, 0 };
          f = open_out("seg", segs[nsegs].id, "vob");
          if (!f) { fail("Can't write to the cache folder"); return; }
          nsegs++; split = 0;
        }
        expect = pci->pci_gi.vobu_e_ptm; segs[nsegs - 1].end = expect;
        if (nseen == capseen) {
          capseen = capseen ? capseen * 2 : 256; seen = realloc(seen, capseen * sizeof *seen);
          if (!seen) exit(3);
        }
        seen[nseen++] = (seen_t){ 0, 0, pci->pci_gi.nv_pck_lbn, dom, pgcn, cur_vts, nsegs - 1, s };
        int ss = pci->hli.hl_gi.hli_ss & 3;
        if (ss && (pci->hli.hl_gi.btn_ns & 63)) {
          menu_t *last = nmenus ? &menus[nmenus - 1] : NULL;
          /* Some discs resend identical buttons in every NAV; only a real change is a new menu. */
          int same = last && last->seg == nsegs - 1 && !memcmp(&last->pci.hli.btn_colit, &pci->hli.btn_colit, sizeof(btn_colit_t))
                     && !memcmp(last->pci.hli.btnit, pci->hli.btnit, sizeof pci->hli.btnit);
          if (!same && (ss == 1 || !last || last->seg != nsegs - 1)) {
            if (nmenus < MAX_MENUS) menus[nmenus++] = (menu_t){ next_id++, nsegs - 1, -1, ss == 1 ? pci->hli.hl_gi.hli_s_ptm : s, *pci };
          } else last->pci = *pci;
        }
        fwrite(block, 1, BLOCK, f);
        break;
      }
      case DVDNAV_BLOCK_OK:
        if (f) { fwrite(block, 1, BLOCK, f); scan_spu(block); bytes += BLOCK; }
        if (block[17] != 0xbb && block[17] != 0xbf && (block[20] & 0x30)) scrambled++;
        if (bytes > MAX_STATE_BYTES) { fclose(f); fail("The menu clip is too long"); return; }
        break;
      case DVDNAV_SPU_CLUT_CHANGE: memcpy(clut, block, sizeof clut); break;
      case DVDNAV_SPU_STREAM_CHANGE: spu_wide = ((dvdnav_spu_stream_change_event_t *)block)->physical_wide; break;
      case DVDNAV_VTS_CHANGE: cur_vts = ((dvdnav_vts_change_event_t *)block)->new_vtsN; split = 1; break;
      case DVDNAV_HOP_CHANNEL: split = 1; break;
      case DVDNAV_WAIT: dvdnav_wait_skip(nav); break;
      case DVDNAV_STILL_FRAME: {
        int len = ((dvdnav_still_event_t *)block)->length;
        if (len == 255) { if (f) fclose(f); print_state(nsegs ? "still" : "stay", -1, 0); return; }
        if (nsegs) segs[nsegs - 1].hold += len;
        dvdnav_still_skip(nav); break;
      }
      case DVDNAV_STOP: if (f) fclose(f); print_state("stop", -1, 0); return;
      default: break;
    }
  }
}

/* Leaves a title whose video can't be read, one program at a time, until the disc picks what follows. */
static int skip_title(int32_t pgcn, int vts) {
  int32_t t, p, g;
  for (int i = 0; i < 256; i++) {
    if (dvdnav_next_pg_search(nav) != DVDNAV_STATUS_OK) return 0;
    if (!dvdnav_is_domain_vts(nav) || cur_vts != vts) return 1;
    if (dvdnav_current_title_program(nav, &t, &p, &g) != DVDNAV_STATUS_OK || p != pgcn) return 1;
  }
  return 0;
}

/* The viewer watched the title to its end: run the VM past it so the disc picks what follows. */
static int finish_title(void) {
  int32_t t, pgcn, pgn, t2, pgcn2, pgn2; uint32_t pos = 0, len = 0, prev = 0; int vts = cur_vts;
  if (pushed && ev == DVDNAV_NAV_PACKET) pushed = 0;
  if (dvdnav_current_title_program(nav, &t, &pgcn, &pgn) != DVDNAV_STATUS_OK) return 0;
  if (dvdnav_get_position(nav, &pos, &len) == DVDNAV_STATUS_OK && len > 2000)
    dvdnav_sector_search(nav, (int64_t)len - 1000, SEEK_SET);
  for (int moved = 0;; ) {
    if (!fetch()) return skip_title(pgcn, vts);
    if (ev == DVDNAV_STOP) { pushed = 1; return 1; }
    if (ev == DVDNAV_WAIT) dvdnav_wait_skip(nav);
    if (ev == DVDNAV_STILL_FRAME) dvdnav_still_skip(nav);
    if (ev == DVDNAV_SPU_CLUT_CHANGE) memcpy(clut, block, sizeof clut);
    if (ev == DVDNAV_SPU_STREAM_CHANGE) spu_wide = ((dvdnav_spu_stream_change_event_t *)block)->physical_wide;
    if (ev == DVDNAV_VTS_CHANGE) cur_vts = ((dvdnav_vts_change_event_t *)block)->new_vtsN;
    if (ev != DVDNAV_NAV_PACKET) continue;
    if (!dvdnav_is_domain_vts(nav) || cur_vts != vts) { pushed = 1; return 1; }
    dvdnav_current_title_program(nav, &t2, &pgcn2, &pgn2);
    if (pgcn2 != pgcn) { pushed = 1; return 1; }
    if (dvdnav_get_position(nav, &pos, &len) == DVDNAV_STATUS_OK) {
      if (moved && pos < prev) { pushed = 1; return 1; }
      prev = pos; moved = 1;
    }
  }
}

static int menu_mode(const char *disc, const char *dir, const char *lang) {
  char line[256], a[32]; int x, y;
  outdir = dir;
  if (dvdnav_open(&nav, disc) != DVDNAV_STATUS_OK) { fail("This isn't a readable DVD image"); return 2; }
  dvdnav_set_readahead_flag(nav, 0);
  dvdnav_set_PGC_positioning_flag(nav, 1);
  dvdnav_menu_language_select(nav, (char *)lang);
  dvdnav_audio_language_select(nav, (char *)lang);
  dvdnav_spu_language_select(nav, (char *)lang);
  gather();
  while (fgets(line, sizeof line, stdin)) {
    int ms = -1;
    /* Some Windows hosts send a UTF-8 marker before the first command. */
    if (!strncmp(line, "\xef\xbb\xbf", 3)) memmove(line, line + 3, strlen(line + 3) + 1);
    if (!strncmp(line, "quit", 4)) break;
    if (sscanf(line, "activate %d %d", &x, &y) == 2) {
      menu_t *m = NULL;
      for (int i = 0; i < nmenus; i++) if (menus[i].id == x) m = &menus[i];
      if (!m) { fail("That menu is no longer open"); continue; }
      pci_t pci = m->pci;
      /* pushed = a NAV already read past the loop point; drop it, the button decides what's next. */
      pushed = 0;
      if (dvdnav_button_select_and_activate(nav, &pci, y) != DVDNAV_STATUS_OK) { fail(dvdnav_err_to_string(nav)); continue; }
      gather();
    } else if (!strncmp(line, "advance", 7)) {
      gather();
    } else if (!strncmp(line, "finish", 6)) {
      if (finish_title()) gather(); else fail(dvdnav_err_to_string(nav));
    } else if (sscanf(line, "menu %31s %d", a, &ms) >= 1) {
      DVDMenuID_t id = !strcmp(a, "title") ? DVD_MENU_Title : !strcmp(a, "chapter") ? DVD_MENU_Part : !strcmp(a, "audio") ? DVD_MENU_Audio
                     : !strcmp(a, "subtitle") ? DVD_MENU_Subpicture : DVD_MENU_Root;
      if (ms > 0 && dvdnav_is_domain_vts(nav)) dvdnav_jump_to_sector_by_time(nav, (uint64_t)ms * 90, 0);
      if (dvdnav_menu_call(nav, id) != DVDNAV_STATUS_OK && (id == DVD_MENU_Title || dvdnav_menu_call(nav, DVD_MENU_Title) != DVDNAV_STATUS_OK)) { fail("This disc doesn't allow that menu here"); continue; }
      pushed = 0; gather();
    } else if (sscanf(line, "part %d %d", &x, &y) == 2) {
      if (dvdnav_part_play(nav, x, y) != DVDNAV_STATUS_OK) { fail(dvdnav_err_to_string(nav)); continue; }
      pushed = 0; gather();
    } else fail("Unknown command");
  }
  dvdnav_close(nav);
  return 0;
}

static int dump_mode(const char *disc, int title, int pgcn, int pgn, int ms) {
  int32_t t, p, g; uint32_t pos, len, prev = 0, vobu_end = 0, first = 0; int writing = 0, started = 0, rc = 0;
  on_spu = print_spu;
  if (dvdnav_open(&nav, disc) != DVDNAV_STATUS_OK) return 2;
  dvdnav_set_readahead_flag(nav, 1);
  dvdnav_set_PGC_positioning_flag(nav, 1);
  if (dvdnav_program_play(nav, title, pgcn, pgn) != DVDNAV_STATUS_OK) { fprintf(stderr, "%s\n", dvdnav_err_to_string(nav)); return 3; }
  for (;;) {
    if (!fetch()) { fprintf(stderr, "%s\n", dvdnav_err_to_string(nav)); rc = 4; break; }
    if (ev == DVDNAV_STOP) break;
    if (ev == DVDNAV_WAIT) dvdnav_wait_skip(nav);
    if (ev == DVDNAV_SPU_CLUT_CHANGE) { memcpy(clut, block, sizeof clut); }
    if (ev == DVDNAV_STILL_FRAME) { if (((dvdnav_still_event_t *)block)->length == 255) break; dvdnav_still_skip(nav); }
    if (ev == DVDNAV_NAV_PACKET) {
      if (!dvdnav_is_domain_vts(nav)) { if (started) break; continue; }
      if (!started) {
        started = 1;
        if (ms > 0 && dvdnav_jump_to_sector_by_time(nav, (uint64_t)ms * 90, 0) == DVDNAV_STATUS_OK) continue;
      }
      dvdnav_current_title_program(nav, &t, &p, &g);
      if (p != pgcn) break;
      if (dvdnav_get_position(nav, &pos, &len) == DVDNAV_STATUS_OK) { if (writing && pos < prev) break; prev = pos; }
      /* The disc's clock can jump between cells, so add up playing time instead. */
      pci_t *pci = dvdnav_get_current_nav_pci(nav);
      if (writing) vobu_at += (int32_t)(vobu_end - vobu_ptm) / 90000.0;
      vobu_ptm = pci->pci_gi.vobu_s_ptm; vobu_end = pci->pci_gi.vobu_e_ptm;
      if (!writing) first = vobu_ptm;
      writing = 1;
    }
    if (writing && ev == DVDNAV_BLOCK_OK) { scan_spu(block); if (early_audio(block, first)) continue; }
    if (writing && (ev == DVDNAV_BLOCK_OK || ev == DVDNAV_NAV_PACKET) && fwrite(block, 1, BLOCK, out) != BLOCK) break;
  }
  fflush(out); dvdnav_close(nav);
  return rc;
}

/* Prints one line per title: its number, length in seconds and number of chapters. */
static int titles_mode(const char *disc) {
  int32_t titles = 0;
  if (dvdnav_open(&nav, disc) != DVDNAV_STATUS_OK) return 2;
  if (dvdnav_get_number_of_titles(nav, &titles) != DVDNAV_STATUS_OK) return 3;
  for (int t = 1; t <= titles; t++) {
    uint64_t *times = NULL, dur = 0; int32_t parts = 0;
    if (!dvdnav_describe_title_chapters(nav, t, &times, &dur)) dur = 0;
    free(times);
    if (dvdnav_get_number_of_parts(nav, t, &parts) != DVDNAV_STATUS_OK) parts = 0;
    fprintf(out, "%d %.3f %d\n", t, dur / 90000.0, parts);
  }
  fflush(out); dvdnav_close(nav);
  return titles ? 0 : 4;
}

static int run(int argc, char **argv) {
#ifdef _WIN32
  int fd = _dup(1); _dup2(2, 1); _setmode(fd, _O_BINARY); out = _fdopen(fd, "wb");
#else
  int fd = dup(1); dup2(2, 1); out = fdopen(fd, "wb");
#endif
  if (argc >= 4 && !strcmp(argv[1], "menu")) return menu_mode(argv[2], argv[3], argc > 4 ? argv[4] : "en");
  if (argc == 7 && !strcmp(argv[1], "dump")) return dump_mode(argv[2], atoi(argv[3]), atoi(argv[4]), atoi(argv[5]), atoi(argv[6]));
  if (argc == 3 && !strcmp(argv[1], "titles")) return titles_mode(argv[2]);
  fprintf(stderr, "usage: discnav menu <disc> <outdir> [lang] | dump <disc> <title> <pgcn> <pgn> <startMs> | titles <disc>\n");
  return 1;
}

int main(int argc, char **argv) {
#ifdef _WIN32
  int n; LPWSTR *w = CommandLineToArgvW(GetCommandLineW(), &n);
  argv = calloc(n + 1, sizeof *argv); argc = n;
  for (int i = 0; i < n; i++) {
    int len = WideCharToMultiByte(CP_UTF8, 0, w[i], -1, NULL, 0, NULL, NULL);
    argv[i] = malloc(len); WideCharToMultiByte(CP_UTF8, 0, w[i], -1, argv[i], len, NULL, NULL);
  }
#endif
  return run(argc, argv);
}
