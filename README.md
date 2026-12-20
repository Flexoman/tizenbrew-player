# TV Player (tizenbrew-player)

A [TizenBrew](https://github.com/reisxd/TizenBrew) site-mod for Samsung Tizen TVs that makes ordinary video websites
usable with a remote control:

- **Mouse mode (default).** An on-screen pointer moved by the arrow keys, OK clicks. Hold a key to speed up, the
  pointer scrolls the page at the top and bottom edge. A link-by-link mode is available too.
- **Switchable HLS player.** It captures the `.m3u8` stream (or a Playerjs playlist) used by the page and plays it
  with a choice of engine (`frame`: a player inside the embed's own iframe; native `<video>`; hls.js) and quality,
  with automatic fallback when an engine fails. Scrub-to-seek on the progress bar.
- **Bookmarks and a quick menu.** TizenBrew's webview has no browser bookmarks, so the module brings its own.
- **Works on more than one site.** Any page whose player loads an `.m3u8` is covered, including players embedded
  in cross-origin iframes (uakino.best with its ashdi.vip player is the reference case).

Why: on some TVs (tested: Q70BA, Tizen 6.5) web players built on hls.js / MSE freeze with the playhead stuck, and
Playerjs on a TV user agent hands the native player a master playlist plus an ad `<video>` and freezes too. A plain
native `<video>` on the highest-quality media playlist plays smoothly in the Samsung browser, but **not** in
TizenBrew's webview (see [Findings on the TV](#findings-on-the-tv)). What does work on Tizen 6.5 inside TizenBrew
is the **`frame` engine**: hls.js running inside the source iframe itself (verified on the TV with hls.js 1.5.20 in
the ashdi iframe: `readyState` 4, time advancing, resume working, no errors). So the module plays there first, at the
**highest quality by default** (see [Quality](#quality)), and lets you switch engines when a given TV or webview
behaves differently.

## Install

1. TV: Developer Mode on, and **Host PC IP set to `127.0.0.1`**, then reboot the TV. TizenBrew only relaunches
   itself in debug mode (needed to inject modules) when the developer IP is `127.0.0.1`; with any other IP it shows
   "debugging not enabled" and modules are not injected. A LAN IP is only needed while installing with `sdb`.
2. Install TizenBrew on the TV (see the TizenBrew README).
3. TizenBrew -> **Module Manager** -> **Add GitHub module** -> enter `Flexoman/tizenbrew-player`.
4. Back on the TizenBrew home screen, open **TV Player**. The start page appears with your bookmarks.

**Does it only work inside TizenBrew?** Yes. The module is a script that TizenBrew's service injects into every page
through the Chrome DevTools Protocol; it is not an app. A stand-alone Tizen `.wgt` that opens a site has no way to
run a script inside that site (and most sites refuse to be framed), so the module cannot simply be repackaged as a
TV app. Anything else that evaluates `tbp.js` in the page (another injector, a userscript manager) would work too.

**After the TV was switched off at the mains:** the TizenBrew app and its module list are stored on the TV, so
nothing has to be reinstalled. Start TizenBrew again (it relaunches itself in debug mode when the developer IP is
`127.0.0.1`) and open **TV Player**. (Assumed from how TizenBrew stores its configuration, not tested over a power cut.)

## Keys

### On a page (player overlay closed)

| Key | Action |
| --- | --- |
| Arrows | **Mouse mode:** move the pointer (8 px per press, up to 40 px while held); at the top or bottom edge Up/Down scroll the page (or the scrollable box under the pointer). **Links mode:** move the focus ring between links and buttons. In a text field Left/Right move the caret, Up/Down leave the field |
| OK / Enter | Mouse mode: click at the pointer (hover events fire while it moves, so hover menus open; text fields get focus and the TV keyboard). Links mode: click the focused element. While the toast "OK: play in TV player" is visible: open the player |
| Back | Go back in history (leaves a text field first) |
| Green, or `1` | Switch Mouse / Links mode (remembered per site). The badge in the top-right corner shows the current mode |
| Yellow | Quick menu (below) |
| Blue | Open the player for the latest captured stream |
| Red, or `0` | Debug panel |
| Play/Pause | Open the player while the toast is visible |

Cross-origin iframes: the pointer position is translated into the iframe's coordinates and handed to the module copy
running inside the iframe, which performs the hover and click there. Arrow keys and OK pressed while the focus is
inside an iframe are forwarded to the top frame in mouse mode.

### Quick menu (Yellow, outside the player)

Up/Down select, Left/Right change a value, OK applies, Yellow or Back closes. Settings are stored in the TV
browser's `localStorage` (global, except the navigation mode, which is per site).

| Item | Meaning |
| --- | --- |
| Navigation mode | Mouse / Links / Off (page keys: the module does not touch arrows and OK, for sites with their own TV UI) |
| Player engine | Auto (the last engine that worked on this site, otherwise `frame` first, then native, then hls.js) / frame / native / hls.js (top page) / AVPlay (only listed when a page exposes `webapis.avplay`). A fixed choice does not fall back when the engine merely fails (an engine that is not available is still skipped) |
| Default quality | Best (the top level, the default) / 1080p / 720p / 480p / Auto (ABR). Used when a stream opens; Green in the player changes it too (see [Quality](#quality)) |
| Debug panel | On / Off |
| Play captured stream | Lists the streams found on the page |
| Test streams (diagnostics) | Plays a public test stream at top level, natively and then through hls.js, and reports the result in the debug panel (see [Test streams](#test-streams)) |
| Add this page to bookmarks | Stores title and address |
| Bookmarks | OK opens, Red removes the highlighted one |
| Home (start page) | Opens the start page |

The badge in the top-right corner dims after a few seconds. In mouse mode you can also move the pointer onto it and
press OK to open the menu.

### Player overlay

| Key | Action |
| --- | --- |
| OK | Play / pause (toggles whenever the scrub marker is not active; the same in the `frame` engine, where the key is forwarded to the iframe and a press that arrives twice counts once). While paused a big pause icon stays in the middle and the OSD (progress bar, time, title) stays visible; after resuming a play icon shows briefly and the OSD hides after about 3 s. While scrubbing: seek to the marker |
| Play, Pause, Play/Pause (media keys) | Play (only when paused), pause (only when playing), toggle. **Stop** pauses and shows the OSD (it no longer closes the player; Back does) |
| OK / Back in the first 5 s | When the player resumed a saved position it shows "Resume from 41:20? OK = resume, Back = start over". Resume is the default (no key needed); OK dismisses the hint, Back jumps to 0:00 and forgets the saved position |
| Left / Right | **Scrub**: move a marker on the progress bar by 10 s per press; held, the step grows (30 s, 1 min, 2 min). Playback goes on, nothing is seeked yet. The target time and the difference to the current time are shown above the marker |
| Up / Down | Scrub 5 minutes back / forward |
| OK (while scrubbing) | Seek to the marker (about 2 s later the scrub display hides) |
| Back (while scrubbing) | Cancel the scrub, no seek. A second Back closes the player. No key for 5 s also cancels |
| Rewind / Fast forward | Immediate -30 s / +30 s |
| Track previous / next | Previous / next episode |
| Green | Quality: cycle **1080p -> 720p -> 480p -> Auto -> 1080p ...** (every level of the stream, best first, then Auto). The OSD names the result, for example `Quality: 1080p (1920x800, 2.1 Mbps)` or `Quality: Auto (now 720p)`. hls.js switches seamlessly (`hls.currentLevel`, no reload); the other engines reload the variant at the same position. The choice is saved as the default quality. Works in every engine, also inside the frame engine |
| Yellow | Engine: frame -> native -> hls.js (+ AVPlay when available). An engine that is not available says so and the cycle goes on. Inside the frame engine Yellow switches hls.js <-> native in the frame, and one more press hands the stream to the top page's native engine |
| Blue | Episode list (D-pad navigable; OK plays; Left/Back goes up a level; Blue or Green closes it) |
| Red, or `0` | Debug panel |
| Back | Close the player (the position is saved first) |

The progress bar is also clickable with a desktop mouse (seeks immediately).

Resume: one record per episode, `{pos, dur, updatedAt, title}`, under a key that is the same for every quality,
engine and frame (the quality segment, the token and everything after `/hls/` are dropped, so `.../hls/1080/<token>/index.m3u8`
and the master `.../hls/<token>/index.m3u8` both give `ashdi.vip/video20/3/new/s_3_ep_3_301577`). It is stored in the
shared store page (the bookmarks iframe, so the top page and the player iframe see the same value) and in the local
storage as a fallback. **The newest `updatedAt` always wins**; an older writer can never replace a newer position. The
position is read once when an episode opens and applied once (when the media is ready); quality and engine
switches continue from the current position, never from the stored one. It is saved about every 5 s while playing,
immediately on pause and after a seek, on close/Back, on `pagehide` / `visibilitychange` / `beforeunload`, and (frame
engine) whenever the iframe reports to the top page. An episode within its last 2 minutes counts as finished and
its position is cleared, as it is when you press Next episode or choose "start over". For playlists the last played
episode is remembered and started again. Playlists (Playerjs JSON with seasons, episodes and voices) continue
with the next episode when one ends.

## Engines and quality

| Engine | What it is | Notes |
| --- | --- | --- |
| `frame` | The player runs **inside the iframe that owns the stream** (for uakino: the `ashdi.vip/vod/...` iframe), with hls.js over MSE (or native `<video>` there, Yellow). | First choice. Segment requests carry the embed's own origin, so hosts that allow only that origin (CORS) work. Needs the module script to run inside that iframe (TizenBrew injects it into every frame) |
| `native` | Plain `<video src=...>` on the chosen variant, in the top page. | The webview's own HLS pipeline. No CORS limits. Fails with `PIPELINE_ERROR_DECODE` in TizenBrew's webview (see findings) |
| `hlsjs` | hls.js 1.5.20 (loaded from jsDelivr on first use) over MSE, in the top page. | Needs a CORS-enabled stream; a stream that only allows its embed's origin fails here (`fragLoadError`) |
| `avplay` | Samsung AVPlay (`webapis.avplay`) on the hardware video plane behind the page. | Only when a page exposes `webapis.avplay`. Not in the automatic chain (never reachable from a TizenBrew site-mod, see findings) |

The automatic chain is `frame` -> `native` -> `hlsjs`. An engine that raises a media error, or shows no playback
progress for 15 s, is replaced by the next one; the text on screen says which engine failed and why. `frame` is
skipped silently when the stream was found in the top page itself (no player iframe). An engine that played for a
couple of seconds becomes the default for that site. Changing quality or engine reloads at the same position.

### Quality

**The default is the best level**, everywhere, and nothing lowers it silently except a real stall (below).

- **hls.js (frame engine, and the top page)** loads the **master playlist**, so it knows every level, and forces the
  top level at start: on `MANIFEST_PARSED` it picks the highest level (by nominal size: 1920x800 is "1080p",
  854x356 is "480p"; the width class counts, because letterboxed films are cropped) and sets `startLevel`,
  `currentLevel` and `nextLevel` to it with `autoLevelCapping = -1`. A manual level switches ABR **off**, so hls.js never
  downswitches on its own bandwidth guesses (this fixes the 480p-only playback seen with v0.3.0, where hls.js started
  at its default 500 kbit/s estimate). `capLevelToPlayerSize` is off. Only **Auto** leaves ABR on, with
  `abrEwmaDefaultEstimate` raised to 5 Mbit/s so it starts high.
- **Green** cycles 1080p, 720p, 480p, Auto and back (all levels of the stream, then Auto). The choice becomes the
  default quality (the Yellow menu item "Default quality" is the same setting: Best / 1080p / 720p / 480p / Auto).
- **Safety net (fixed level only, never in Auto).** If the playhead is stuck for 4 s with `readyState < 3` while playing,
  or the MSE stall detector fires, or hls.js reports 3 `bufferStalledError` within 30 s, or no data arrives for 15 s
  at the start, the player steps **down one level** by itself, shows `1080p stalled -> 720p` on the OSD, logs it, and
  remembers per stream host the highest level that is known to play (`localStorage` key `tbp.lvl`): the next start with
  the "Best" default begins there. After 60 s of smooth playback at a level above that cap the cap is raised (or removed
  at the top level), and an explicit Green pick overrides it. It never steps **up** by itself. A paused video, a seek
  or a scrub is never counted as a stall. If hls.js falls back to a lower level by itself because segments time out,
  that is adopted and reported the same way.
- When the master playlist is degraded (an ashdi master that lists fewer qualities than the host really serves, found
  by probing the `.../hls/1080|720|480/...` paths), hls.js plays the chosen variant and a quality change reloads it at
  the same position; the native engines always work this way.
- The debug panel shows `level i/n WxH bitrate`, `ABR on/off`, the host cap and every automatic downswitch.

Quality list outside hls.js' level mode: the variants of the master playlist (highest first) plus the master itself as
the last entry. For hosts with `.../hls/<height>/<token>/index.m3u8` paths (ashdi) the module also probes the 1080,
720 and 480 paths, because their masters are sometimes degraded.

### The frame engine

Some embeds only let their own origin fetch the stream's segments: ashdi.vip answers segment requests with
`Access-Control-Allow-Origin: https://ashdi.vip` only. hls.js running in the top page (uakino.best) is therefore
refused (`fragLoadError`), and the native `<video>` fails in this webview. The same script runs in every frame, so:

1. A frame that captures a stream reports it to the top frame (`postMessage`); the top frame keeps the sending
   window (`event.source` and origin) with the stream.
2. To play, the top frame sends `{type:'fp-open', url, list, leafPath, engine, quality, start, ...}` to that window.
   The frame answers `fp-ack` at once; no answer within 3 s (script not injected there) means the engine fails and
   the next one is tried.
3. Inside the frame the script builds the same full-screen player as the top overlay (OSD, scrub, quality, episode
   list, resume), plays with hls.js, pauses and mutes the site's own player and ad videos, and once playback
   started it releases the page's media elements (no second decoder session, no second hls.js fetching).
4. The top frame makes the `<iframe>` element cover the viewport (`position:fixed`, `100vw x 100vh`, maximum
   z-index; ancestors with `transform`/`filter`/`contain` are neutralised) and forwards every remote key to the
   frame (`fkey` messages; the iframe is also focused, and keys it receives itself are handled there). All inline
   styles are restored when the player closes.
5. The frame reports its state once a second (`fp-status`: engine, resolution, time, decoded frames, results, log
   tail; shown in the debug panel) and, when closed, its position (`fp-closed`) so the top frame can save the
   resume point. If every in-frame engine fails, it sends `fp-fail` and the top frame continues with its next
   engine.

In-frame engines: hls.js first (config for the TV: worker on, `maxBufferLength` 30, `maxMaxBufferLength` 60,
`backBufferLength` 30, master playlist with the default level forced, see [Quality](#quality)), then native `<video>`
in the frame. **MSE stall detection:** if
the playhead does not move for 4 s while `readyState >= 3` and the video is not paused, it is logged as
`MSE stall` (with buffered range and decoded frames) in the debug panel, `recoverMediaError()` is tried once, and
the second stall switches to native-in-frame. The same detector runs for hls.js in the top page.

Limits: only an iframe that is a direct child of the top document can be used (a nested player iframe is not);
the player in the frame cannot outlive a navigation of that frame; the site's own player in the frame stays
released until the frame reloads.

### Findings on the TV

Measured on a Q70BA (Tizen 6.5) inside TizenBrew v2.0.5, user agent
`Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.5) AppleWebKit/537.36 (KHTML, like Gecko) 108.0.5359.1/6.5 TV Safari/537.36 UWE/0.2.27108`:

- **AVPlay is not reachable from a site-mod page.** `window.webapis` exists as an object but has no `avplay`;
  `window.tizen` is `undefined`. Loading `$WEBAPIS/webapis/webapis.js` into the page does not work and throws
  `Cannot redefine property: _type` inside the site's own scripts, so the module no longer injects it; it only
  probes the existing `window.webapis`. (Samsung docs: AVPlay needs the packaged-app `webapis.js` and a plugin
  object, TizenBrew's UI app has them, a remote site does not.)
- **v0.3.0 result: the `frame` engine plays.** hls.js 1.5.20 inside the ashdi iframe plays in TizenBrew's webview
  (`readyState` 4, time advancing, resume works, no errors), while native `<video>` (top page and in-frame) gives
  `MEDIA_ERR_DECODE` and hls.js in the top page gives `fragLoadError` (CORS), as expected. It first ran at 854x356
  because hls.js started its ABR from the master at the lowest level; v0.4.0 forces the top level instead.
  `iframe fetch ... Failed to fetch` in the log is the top page's own attempt to read the cross-origin iframe, refused by
  CORS: an informational line, nothing is wrong.
- **Native HLS fails in TizenBrew's UWE webview** (`MEDIA_ERR_DECODE: PIPELINE_ERROR_DECODE`) for the master and
  for the 1080, 720 and 480 variants, although `canPlayType` says `maybe` and the Samsung built-in browser (same
  Chromium 108, but not UWE) plays the same URL.
- `canPlayType` for HLS types is `maybe`; `MediaSource.isTypeSupported` is `probably` for H.264 High L4.0 and
  H.264 + AAC, so MSE is available. In the Samsung browser hls.js stalled with decoded frames and a stuck playhead;
  whether the UWE webview does the same is what the frame engine and the **Test streams** diagnostics tell.
- **CORS:** the ashdi segment hosts allow only `https://ashdi.vip`. hls.js in the uakino page gets
  `networkError / fragLoadError`; inside the ashdi iframe the same requests pass (verified on desktop Chrome with
  the real ashdi stream and with a local stream that allows only the iframe's origin).
- TizenBrew injects the script into 4 frames of a uakino series page (top, YouTube embed, the module's own store
  iframe, and the ashdi iframe), so the frame engine can reach the player frame.

### Test streams

Quick menu -> **Test streams (diagnostics)**. It opens the debug panel and plays the public Mux test stream
(`https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8`, CORS-enabled) at top level, first with the native `<video>`,
then with hls.js, for up to 20 s each (a small preview shows in the corner; Back aborts). The result per engine is
`plays: WxH, t=..., frames decoded/dropped`, or `error <code> <name>`, `stall@<time> ...`, `no progress after 20 s`,
or the hls.js error details. It tells whether native HLS works at all in this webview and whether MSE stalls in
general, independent of any site. The last result is kept and shown in the panel until the next run.

## Bookmarks

localStorage is per origin, so bookmarks live on the start page's origin (`https://flexoman.github.io`). From any
other site the module talks to `docs/store.html` through a hidden iframe and `postMessage`, so one list is shared by
all sites. The TV webview (Chromium 108 or older) does not partition third-party storage, so this works there. Where
storage is partitioned (recent desktop Chrome) or the iframe is blocked by the site's CSP, the module falls back to a
per-site list and the quick menu / debug panel say so (`bookmarks: this site only`).

- Add: quick menu -> **Add this page to bookmarks** (title and address of the current page).
- Open: quick menu -> **Bookmarks** -> OK, or from the start page tiles. **Home** opens the start page.
- Remove: Red in the bookmark list, or the x button next to a tile on the start page.
- A fresh list contains uakino.best. Tiles saved by version 0.1.x are carried over on first run.
- Privacy note: any web page can read and change the list (it is only addresses) by sending the same messages to the
  store page. The same page also holds the resume positions (stream key, time, title), readable the same way.
- A dedicated Home key is not provided. Keys other than the ones in `package.json` must be registered through
  TizenBrew, and TizenBrew registers the whole list without error handling, so one key name the TV does not
  support would stop the module from launching.

## How it works

TizenBrew attaches to the page through the Chrome DevTools Protocol and evaluates the module's `main` script
(`tbp.js`) in every new execution context: every document in every frame, and again after every navigation, also to
other domains. Verified on a TV: the debug panel showed 8 injected frames on a uakino page, including cross-origin
ashdi.vip iframes, ad iframes and a YouTube embed. So the script lives in the top page and in embedded player
iframes.

Per frame (http/https only, initialised once per frame):

- hooks `XMLHttpRequest.open`, `fetch`, `HTMLMediaElement.src`, `<source>.src`, `setAttribute('src')`, `Hls.loadSource`;
- watches Resource Timing, DOM insertions of `<video>`/`<source>`, and parses inline scripts for Playerjs configs
  (`file:"..."` as a stream, a `[1080p]url,[480p]url` list, or a JSON playlist with `title`/`file`/`folder`);
- ignores ad-like URLs (`vast`, `preroll`, `adwise`, ...);
- reports what it found to the top frame with `postMessage({tbp:1, ...})`; the same stream reported by several
  frames is one entry.

The top frame shows the toast and opens the overlay. With the `frame` engine the overlay stays transparent and the
player runs inside the iframe (see above); with the other engines the top frame resolves the master playlist
(`#EXT-X-STREAM-INF`) and plays it in the overlay. In both cases every other `<video>`/`<audio>` in all frames is
paused and muted, and the page's players are hidden while the player is open (so ad videos cannot hold the hardware
decoder).

Details worth knowing:

- If the master has separate audio renditions (`AUDIO="..."`), the master itself is played (a variant alone would
  be silent).
- If an iframe did not get the script (not injected), the top frame fetches the iframe document itself and parses
  it, as far as CORS allows.
- Errors thrown by the page's own scripts (for example a site script touching a cross-origin frame: `SecurityError:
  Blocked a frame with origin ... from accessing a cross-origin frame`) are counted in the debug panel (`page script
  errors (not ours)`, with file and line) but not listed as module errors. The module itself never reads a
  cross-origin frame's properties (only `postMessage`); if such an error carries `[run from tbp.js:N]`, one of the
  module's synthetic pointer events ran the site's handler.

## Adding sites

The start page (`docs/index.html`, served by GitHub Pages) has an address field: type an address, press **Open**,
or **Add to bookmarks**. Any http(s) site works, the module is injected whatever the domain. To make TizenBrew open a
specific site directly, fork the repo and set `websiteURL` in `package.json`.

## Debug panel (Red or `0`)

Large monospace text covering the screen: version, navigation mode, bookmark storage mode; the full
`navigator.userAgent`; `webapis` / `avplay` / `tizen` availability and `productinfo` model / firmware (when exposed);
`canPlayType` results for HLS and H.264 types; `MediaSource.isTypeSupported` results; hls.js state; injected frames;
captured streams; **per-engine results for the current stream** (for example
`frame-hlsjs: stall@0.1 | frame-native: plays 1920x800 | native: decode err 3 | hlsjs-top: fragLoadError`);
the player (engine, quality, `videoWidth x videoHeight`, `readyState`, time, decoded and dropped frames; for the
frame engine the state reported by the iframe, the cover rectangle and the iframe's log tail); the quality state
(`level i/n WxH bitrate`, ABR on/off, the default and the per-host cap, automatic downswitches); the resume state (key,
stored position and when it was updated, last save and where it went, the position that was applied); the last test
streams result; the last errors; page script errors that are not ours (with file:line, and `[run from tbp.js:N]`
when one of the module's synthetic pointer events triggered the site's handler); the log.

## Troubleshooting

- **Start page says "Module script not detected"**: you opened the page outside TizenBrew, or the TV's Host PC
  IP is not `127.0.0.1`, or the TizenBrew service was not restarted after changing the module. Relaunch TizenBrew.
- **No toast on a video page**: press Red (or `0`) for the debug panel. `frames injected` shows how many frames
  run the script, `streams` lists what was captured, `log` has the details. If `frames injected` is 1 while the page
  has a player iframe, the iframe is not reached by TizenBrew; the fallback fetch may be blocked by CORS.
- **Media error 3 `PIPELINE_ERROR_DECODE` or 4 `SRC_NOT_SUPPORTED` in the native engine**: the overlay tries the
  next engine by itself (auto mode). Compare with the debug panel's `canPlayType` / `MSE` lines and run **Test
  streams**. Green switches quality (a lower variant may decode where 1080 does not), Yellow switches engine by hand.
- **"frame: the iframe did not answer within 3 s"**: the module script is not running in the player iframe (the
  debug panel's `frames injected` list shows which frames have it). The next engine is tried.
- **`frame-hlsjs: stall@...`**: MSE stalls in this webview. The frame engine already fell back to native-in-frame;
  send the debug panel text and the **Test streams** result.
- **hls.js (top page) says network error on the first segment**: the host does not allow the page's origin (CORS).
  Use the `frame` engine.
- **Picture stalls at some point**: on a fixed quality the player steps down one level by itself after 4 s
  (`1080p stalled -> 720p`, see [Quality](#quality)); otherwise after 9 s without progress the OSD says so. Green
  switches quality, Yellow the engine.
- **Playback starts at an unexpected position**: the debug panel's resume lines show the key, the stored position
  and when it was last saved. Back during the first 5 s ("Resume from ...?") starts over and forgets the position.
- **Pointer is in the way or arrows do nothing on a site with its own TV interface**: Green switches to Links mode;
  the quick menu can switch navigation off (the site gets the keys).
- **Back leaves the page instead of closing something**: Back is `history.back()` when no overlay is open.

## Updating

TizenBrew fetches `https://cdn.jsdelivr.net/gh/Flexoman/tizenbrew-player/package.json` and the `main` file from the
same unversioned base. jsDelivr resolves an unversioned GitHub URL to the **latest tag** (semver); only a repo
without tags falls back to the default branch. Therefore, to publish an update:

1. Bump `version` in `package.json` and `TBP_VERSION` in `tbp.js`.
2. Commit, push, then tag and push the tag: `git tag v0.4.1 && git push origin v0.4.1`.
3. Purge jsDelivr's cached "latest" resolution (the CDN keeps it for hours):

   ```
   curl https://purge.jsdelivr.net/gh/Flexoman/tizenbrew-player/package.json
   curl https://purge.jsdelivr.net/gh/Flexoman/tizenbrew-player/tbp.js
   curl https://purge.jsdelivr.net/gh/Flexoman/tizenbrew-player@latest/package.json
   curl https://purge.jsdelivr.net/gh/Flexoman/tizenbrew-player@latest/tbp.js
   ```

4. On the TV, fully restart TizenBrew (exit it; if the old script is still used, reboot the TV). The service keeps
   the script it already downloaded in memory until it restarts.

The start page and `store.html` are served from GitHub Pages (`/docs` on `main`) and update a minute or so after each
push.

## Development

No build step, no dependencies. `tbp.js` is one classic script, ES2017 only (the TV webview is an older
Chromium). Check with `node --check tbp.js` and `npx acorn --ecma2017 --silent tbp.js`.

To try it on a desktop browser, serve the repository (`python3 -m http.server`), open `docs/test.html` and inject
the file, for example `s=document.createElement('script');s.src='/tbp.js';document.head.appendChild(s)`. Real keys
are mapped as keyboard events with the Samsung key codes (Enter 13, Back 10009, Red 403, Green 404,
Yellow 405, Blue 406); `Escape` also closes the player on a desktop. Chrome blocks autoplay without a click on the
page, and its native HLS support is slow to start: click the page once, and expect the native engine to be replaced
by hls.js after 15 s when it does not start.

`docs/test.html` carries a Playerjs-style playlist (two HLS streams and one MP4) for a quick end-to-end check
without any site.

## Known limits

- The module cannot unlock streams that need the page's `Referer`, cookies or custom headers: the native
  `<video>` sends the top page's origin only.
- DRM-protected or MSE-only (blob URL) streams are not capturable.
- The hls.js engine in the top page cannot fetch a stream whose segments only allow the embed's own origin (ashdi:
  `https://ashdi.vip` only); that is what the `frame` engine is for. The frame engine needs a direct-child iframe
  with the module script injected.
- The mouse pointer cannot trigger CSS `:hover` rules (only script-driven hover handlers).
- `evaluateScriptOnDocumentStart` is intentionally not set. In the TizenBrew 2.0.x sources the UI skips the
  navigation to `websiteURL` in that mode and waits for a service reply whose payload (module name) does not match
  the UI's lookup (full module name), so it most likely never navigates. The default mode evaluates the script in
  every new execution context anyway, a moment after the document is created.

## License

MIT
