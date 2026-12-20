# TV Player (tizenbrew-player)

A [TizenBrew](https://github.com/reisxd/TizenBrew) site-mod for Samsung Tizen TVs that makes ordinary video websites
usable with a remote control:

- **Mouse mode (default).** An on-screen pointer moved by the arrow keys, OK clicks. Hold a key to speed up, the
  pointer scrolls the page at the top and bottom edge. A link-by-link mode is available too.
- **Switchable HLS player.** It captures the `.m3u8` stream (or a Playerjs playlist) used by the page and plays it
  in an overlay with a choice of engine (native `<video>`, Samsung AVPlay, hls.js) and quality, with automatic
  fallback when an engine fails. Scrub-to-seek on the progress bar.
- **Bookmarks and a quick menu.** TizenBrew's webview has no browser bookmarks, so the module brings its own.
- **Works on more than one site.** Any page whose player loads an `.m3u8` is covered, including players embedded
  in cross-origin iframes (uakino.best with its ashdi.vip player is the reference case).

Why: on some TVs (tested: Q70BA, Tizen 6.5) web players built on hls.js / MSE freeze with the playhead stuck, and
Playerjs on a TV user agent hands the native player a master playlist plus an ad `<video>` and freezes too. A plain
native `<video>` on the highest-quality media playlist plays smoothly in the TV's browser, so the module starts
there and lets you switch when a given TV or webview behaves differently.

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
| Player engine | Auto (last engine that worked on this site, native first, then fallback) / native / AVPlay / hls.js. A fixed choice disables the automatic fallback |
| Quality | Best / 1080 / 720 / 480 / Auto (master playlist: the engine chooses). Used when a stream opens |
| Debug panel | On / Off |
| Play captured stream | Lists the streams found on the page |
| Add this page to bookmarks | Stores title and address |
| Bookmarks | OK opens, Red removes the highlighted one |
| Home (start page) | Opens the start page |

The badge in the top-right corner dims after a few seconds. In mouse mode you can also move the pointer onto it and
press OK to open the menu.

### Player overlay

| Key | Action |
| --- | --- |
| OK | Play / pause. While scrubbing: seek to the marker |
| Left / Right | **Scrub**: move a marker on the progress bar by 10 s per press; held, the step grows (30 s, 1 min, 2 min). Playback goes on, nothing is seeked yet. The target time and the difference to the current time are shown above the marker |
| Up / Down | Scrub 5 minutes back / forward |
| OK (while scrubbing) | Seek to the marker (about 2 s later the scrub display hides) |
| Back (while scrubbing) | Cancel the scrub, no seek. A second Back closes the player. No key for 5 s also cancels |
| Rewind / Fast forward | Immediate -30 s / +30 s |
| Track previous / next | Previous / next episode |
| Green | Quality: cycle the variants (the last entry is the master playlist) |
| Yellow | Engine: native -> AVPlay -> hls.js. An engine that is not available says so and the cycle goes on |
| Blue | Episode list (D-pad navigable; OK plays; Left/Back goes up a level; Blue or Green closes it) |
| Red, or `0` | Debug panel |
| Back / Stop | Close the player |

The progress bar is also clickable with a desktop mouse (seeks immediately).

Resume: the position is stored per stream (`localStorage`, key without token-like URL segments). Reopening the
same stream continues where it stopped. For playlists the last played episode is remembered and started again.
Playlists (Playerjs JSON with seasons, episodes and voices) continue with the next episode when one ends.

## Engines and quality

| Engine | What it is | Notes |
| --- | --- | --- |
| `native` | Plain `<video src=...>` on the chosen variant. | The TV's own HLS pipeline. No CORS limits. First choice |
| `avplay` | Samsung AVPlay (`webapis.avplay`) drawing on the hardware video plane behind the page. | Only when `webapis` is reachable from the page (see below) |
| `hlsjs` | hls.js 1.5.20 (loaded from jsDelivr on first use) over MSE. | Needs a CORS-enabled stream; it runs in the top page, so a stream that only allows its own embed origin cannot be fetched |

The OSD shows the active engine and quality (Yellow / Green hints). The overlay switches engine by itself in auto
mode: an engine that raises a media error, or shows no playback progress for 15 s, is replaced by the next one
(native -> AVPlay if available -> hls.js). The text on screen says which engine failed and why. An engine that
played for a couple of seconds becomes the default for that site. Changing quality or engine reloads at the same
position.

Quality list: the variants of the master playlist (highest first) plus the master itself as the last entry. For
hosts with `.../hls/<height>/<token>/index.m3u8` paths (ashdi) the module also probes the 1080, 720 and 480 paths,
because their masters are sometimes degraded.

### AVPlay from a TizenBrew module

Findings, separated into verified and assumed:

- Verified (TizenBrew sources): the module script is evaluated in the page with `Runtime.evaluate` in the page's own
  JavaScript context, in every frame and again after each navigation. So whatever the webview exposes to that page
  (`window.webapis`, `window.tizen`) is visible to the module. TizenBrew's own UI page loads
  `$WEBAPIS/webapis/webapis.js` and calls `tizen.*` and `webapis.network`; neither TizenBrew nor TizenTube modules use
  them from a site.
- Verified (Samsung docs): AVPlay needs `$WEBAPIS/webapis/webapis.js`, an `<object type="application/avplayer">`,
  `setDisplayRect` in 1920x1080 units, and it renders behind the web layer (the page must be transparent). The
  `avplay` privilege is not used since 2015 models.
- Assumed / unknown: whether the webview still exposes `webapis` and `tizen` after TizenBrew navigates to a remote
  origin. TizenBrew's `config.xml` has `<access origin="*">` and no `productinfo` privilege. The module therefore
  checks `window.webapis.avplay` and, if missing, tries to load `$WEBAPIS/webapis/webapis.js` and
  `/$WEBAPIS/webapis/webapis.js` once; the outcome is printed in the debug panel (`webapis=`, `tizen=`,
  `webapis.js:` lines). If AVPlay is not reachable the engine reports "not available" and is skipped.
- The AVPlay code path is exercised on desktop only against a mock `webapis.avplay`; it has not run on a real TV yet.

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
  store page.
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

The top frame shows the toast, resolves the master playlist (`#EXT-X-STREAM-INF`), opens the overlay, pauses and
mutes every other `<video>`/`<audio>` in all frames, and hides the page's players while the overlay is open (so ad
videos cannot hold the hardware decoder).

Details worth knowing:

- If the master has separate audio renditions (`AUDIO="..."`), the master itself is played (a variant alone would
  be silent).
- If an iframe did not get the script (not injected), the top frame fetches the iframe document itself and parses
  it, as far as CORS allows.
- Errors thrown by the page's own scripts (for example a site script touching a cross-origin frame) are counted in
  the debug panel (`page script errors`) but not listed as module errors.

## Adding sites

The start page (`docs/index.html`, served by GitHub Pages) has an address field: type an address, press **Open**,
or **Add to bookmarks**. Any http(s) site works, the module is injected whatever the domain. To make TizenBrew open a
specific site directly, fork the repo and set `websiteURL` in `package.json`.

## Debug panel (Red or `0`)

Large monospace text covering the screen: version, navigation mode, bookmark storage mode; the full
`navigator.userAgent`; `webapis` / `avplay` / `tizen` availability, `webapis.js` load outcome and
`productinfo` model / firmware; `canPlayType` results for HLS and H.264 types; `MediaSource.isTypeSupported` results;
hls.js state; injected frames; captured streams; the player (engine, quality, `videoWidth x videoHeight`,
`readyState`, time, decoded and dropped frames); the last 10 errors; the log.

## Troubleshooting

- **Start page says "Module script not detected"**: you opened the page outside TizenBrew, or the TV's Host PC
  IP is not `127.0.0.1`, or the TizenBrew service was not restarted after changing the module. Relaunch TizenBrew.
- **No toast on a video page**: press Red (or `0`) for the debug panel. `frames injected` shows how many frames
  run the script, `streams` lists what was captured, `log` has the details. If `frames injected` is 1 while the page
  has a player iframe, the iframe is not reached by TizenBrew; the fallback fetch may be blocked by CORS.
- **Media error 3 `PIPELINE_ERROR_DECODE` or 4 `SRC_NOT_SUPPORTED` in the native engine**: the overlay tries the
  next engine by itself (auto mode). Compare with the debug panel's `canPlayType` / `MSE` lines. Green switches
  quality (a lower variant may decode where 1080 does not), Yellow switches engine by hand.
- **AVPlay says "not available"**: `webapis` is not reachable from the page (see the section above). Send the debug
  panel text.
- **hls.js says network error on the first segment**: the host does not allow the page's origin (CORS). Use the
  native engine.
- **Picture stalls at some point**: after 9 s without progress the OSD says so. Green switches quality, Yellow
  the engine.
- **Pointer is in the way or arrows do nothing on a site with its own TV interface**: Green switches to Links mode;
  the quick menu can switch navigation off (the site gets the keys).
- **Back leaves the page instead of closing something**: Back is `history.back()` when no overlay is open.

## Updating

TizenBrew fetches `https://cdn.jsdelivr.net/gh/Flexoman/tizenbrew-player/package.json` and the `main` file from the
same unversioned base. jsDelivr resolves an unversioned GitHub URL to the **latest tag** (semver); only a repo
without tags falls back to the default branch. Therefore, to publish an update:

1. Bump `version` in `package.json` and `TBP_VERSION` in `tbp.js`.
2. Commit, push, then tag and push the tag: `git tag v0.2.1 && git push origin v0.2.1`.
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
- The hls.js engine runs in the top frame, so a stream whose segments only allow the embed's own origin (ashdi:
  segments allow `https://ashdi.vip` only) works only when the top page is that origin. It plays the ashdi master
  in a desktop browser on `ashdi.vip` itself.
- The mouse pointer cannot trigger CSS `:hover` rules (only script-driven hover handlers).
- `evaluateScriptOnDocumentStart` is intentionally not set. In the TizenBrew 2.0.x sources the UI skips the
  navigation to `websiteURL` in that mode and waits for a service reply whose payload (module name) does not match
  the UI's lookup (full module name), so it most likely never navigates. The default mode evaluates the script in
  every new execution context anyway, a moment after the document is created.

## License

MIT
