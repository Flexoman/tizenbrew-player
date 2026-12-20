# TV Player (tizenbrew-player)

A [TizenBrew](https://github.com/reisxd/TizenBrew) site-mod for Samsung Tizen TVs that
makes ordinary video websites usable with a remote control:

- **Native HLS player.** It captures the `.m3u8` stream (or a Playerjs playlist) used by the page, then plays it
  in a plain `<video src="...">` overlay, so the TV's own HLS engine does the work. It picks the highest quality
  variant itself, because the TV would otherwise start at the lowest one.
- **D-pad browsing.** Arrow keys move a visible focus ring between links, buttons, inputs and clickable elements.
  OK clicks, Back goes back.
- **Works on more than one site.** Any page whose player loads an `.m3u8` is covered, including players embedded in
  cross-origin iframes (uakino.best with its ashdi.vip player is the reference case).

Why: on some TVs (tested: Q70BA, Tizen 6.5) web players built on hls.js / MSE freeze with the playhead stuck,
and Playerjs on a TV user agent hands the native player a master playlist plus an ad `<video>` and freezes too.
A plain native `<video>` on the highest-quality media playlist plays smoothly.

## Install

1. TV: Developer Mode on, and **Host PC IP set to `127.0.0.1`**, then reboot the TV. TizenBrew only relaunches
   itself in debug mode (needed to inject modules) when the developer IP is `127.0.0.1`; with any other IP it shows
   "debugging not enabled" and modules are not injected. A LAN IP is only needed while installing with `sdb`.
2. Install TizenBrew on the TV (see the TizenBrew README).
3. TizenBrew -> **Module Manager** -> **Add GitHub module** -> enter `Flexoman/tizenbrew-player`.
4. Back on the TizenBrew home screen, open **TV Player**. The start page appears. Pick a site or type an address.

## Keys

| Key | Page (overlay closed) | Player overlay |
| --- | --- | --- |
| Arrows | Move focus ring (inside a text field: Left/Right move the caret, Up/Down leave the field) | Left/Right -10/+10 s, Up/Down -60/+60 s (hold to accelerate) |
| OK / Enter | Click the focused element. While the toast "OK: play in TV player" is visible: open the player | Play / pause |
| Back | Go back in history (leaves the text field first when typing) | Close player (closes the episode list first, one level at a time) |
| Blue | Open the player for the latest captured stream | - |
| Green | - | Episode list (D-pad navigable; OK plays; Left/Back goes up a level) |
| Yellow | Toggle D-pad navigation on/off (for sites with their own TV UI) | Cycle quality variants (the last entry is the master playlist, TV picks) |
| Red or `0` | Debug panel | Debug panel |
| Play/Pause, Play, Pause, Stop | Play/Pause opens the player while the toast is visible | Toggle / play / pause / close |
| Rewind / Fast forward | - | -30 s / +30 s |
| Track next / previous | - | Next / previous episode |

Resume: the position is stored per stream (`localStorage`, key without token-like URL segments). Reopening the
same stream continues where it stopped. For playlists the last played episode is remembered and started again.
Playlists (Playerjs JSON with seasons, episodes and voices) continue with the next episode when one ends.

## How it works

TizenBrew attaches to the page through the Chrome DevTools Protocol and evaluates the module's `main` script
(`tbp.js`) in every new execution context: every document in every frame that is in the same renderer, and again
after every navigation, also to other domains. So the script lives in the top page and in embedded player iframes.

Per frame (http/https only, initialised once per frame):

- hooks `XMLHttpRequest.open`, `fetch`, `HTMLMediaElement.src`, `<source>.src`, `setAttribute('src')`, `Hls.loadSource`;
- watches Resource Timing, DOM insertions of `<video>`/`<source>`, and parses inline scripts for Playerjs configs
  (`file:"..."` as a stream, a `[1080p]url,[480p]url` list, or a JSON playlist with `title`/`file`/`folder`);
- ignores ad-like URLs (`vast`, `preroll`, `adwise`, ...);
- reports what it found to the top frame with `postMessage({tbp:1, ...})`.

The top frame shows the toast, resolves the master playlist (`#EXT-X-STREAM-INF`, highest `BANDWIDTH`), opens the
overlay with a plain `<video>`, pauses and mutes every other `<video>`/`<audio>` in all frames, and hides the
page's players while the overlay is open (so ad videos cannot hold the hardware decoder).

Details worth knowing:

- If the master has separate audio renditions (`AUDIO="..."`), the master itself is played (the variant alone
  would be silent).
- For `.../hls/<token>/index.m3u8` style hosts (ashdi) it also probes `.../hls/1080/<token>/index.m3u8`, because
  their masters are sometimes degraded.
- If an iframe did not get the script (not injected), the top frame fetches the iframe document itself and parses
  it, as far as CORS allows.
- Keys pressed while an iframe has focus are forwarded to the top frame.

## Adding sites

The start page (`docs/index.html`, served by GitHub Pages) has an address field. Type an address, press Open, or
**Save as tile** to keep it on the start page (stored in the TV browser's `localStorage`). Any http(s) site works,
the module is injected whatever the domain. To change the built-in tiles, edit `docs/index.html` in your fork.

To make TizenBrew open a specific site directly, fork the repo and set `websiteURL` in `package.json`.

## Troubleshooting

- **Start page says "Module script not detected"**: you opened the page outside TizenBrew, or the TV's Host PC
  IP is not `127.0.0.1`, or the TizenBrew service was not restarted after changing the module. Relaunch TizenBrew.
- **No toast on a video page**: press Red (or `0`) for the debug panel. `frames injected` shows how many frames
  run the script, `streams` lists what was captured, `log` has the details. If `frames injected` is 1 while the page
  has a player iframe, the iframe is not reached by TizenBrew (out-of-process frame); the fallback fetch may be
  blocked by CORS. Report it with the debug text.
- **Toast appears but the player shows a media error**: the error code and URL are printed on screen. Code 4
  (`SRC_NOT_SUPPORTED`) on the TV usually means the host rejects requests without the original `Referer` or the
  stream uses an unsupported codec. Try Yellow (other quality / master).
- **Picture stalls at some point**: after 9 s without progress the OSD says so. Yellow switches quality.
- **Arrow keys do the wrong thing on a site with its own TV interface**: press Yellow to turn D-pad navigation off.
- **Back leaves the page instead of closing something**: Back is `history.back()` when no overlay is open.

## Updating

TizenBrew fetches `https://cdn.jsdelivr.net/gh/Flexoman/tizenbrew-player/package.json` and the `main` file from the
same unversioned base. jsDelivr resolves an unversioned GitHub URL to the **latest tag** (semver); only a repo
without tags falls back to the default branch. Therefore, to publish an update:

1. Bump `version` in `package.json` and `TBP_VERSION` in `tbp.js`.
2. Commit, push, then tag and push the tag: `git tag v0.1.1 && git push origin v0.1.1`.
3. Purge jsDelivr's cached "latest" resolution (the CDN keeps it for hours):

   ```
   curl https://purge.jsdelivr.net/gh/Flexoman/tizenbrew-player/package.json
   curl https://purge.jsdelivr.net/gh/Flexoman/tizenbrew-player/tbp.js
   ```

   (or open those URLs in a browser).
4. On the TV, fully restart TizenBrew (exit it; if the old script is still used, reboot the TV). The service keeps
   the script it already downloaded in memory until it restarts.

The start page is served from GitHub Pages (`/docs` on `main`) and updates a minute or so after each push.

## Development

No build step, no dependencies. `tbp.js` is one classic script, ES2017 only (the TV webview is an older
Chromium). Check with `node --check tbp.js` and `npx acorn --ecma2017 --silent tbp.js`.

To try it on a desktop browser, open any page (or `docs/test.html` through a local web server) and inject the
file, for example `s=document.createElement('script');s.src='/tbp.js';document.head.appendChild(s)`. Real keys
are mapped as keyboard events with the Samsung key codes (Enter 13, Back 10009, Red 403, Green 404,
Yellow 405, Blue 406); `Escape` also closes the player on a desktop.

`docs/test.html` carries a Playerjs-style playlist (two HLS streams and one MP4) for a quick end-to-end check
without any site.

## Known limits

- The module cannot unlock streams that need the page's `Referer`, cookies or custom headers: the native
  `<video>` sends the top page's origin only.
- DRM-protected or MSE-only (blob URL) streams are not capturable.
- The out-of-process iframe case is untested on a real TV (see Troubleshooting).
- `evaluateScriptOnDocumentStart` is intentionally not set. In the TizenBrew 2.0.x sources the UI skips the
  navigation to `websiteURL` in that mode and waits for a service reply whose payload (module name) does not match
  the UI's lookup (full module name), so it most likely never navigates. The default mode evaluates the script in
  every new execution context anyway, a moment after the document is created.

## License

MIT
