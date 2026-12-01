# Screen Dimmer

An Electron app that puts an always-on-top, semi-transparent overlay over any
part of the screen to tone down its brightness — handy for a glaring video,
a white web page next to a dark editor, or a too-bright second monitor.

## Install

Download from the [latest release](https://github.com/Alexandr-Kravchuk/screen-dimmer/releases/latest).

**macOS** (Apple silicon and Intel, signed and notarized): open
`Screen-Dimmer-<version>-mac-universal.dmg` and drag **Screen Dimmer** to
Applications. Launch it from Spotlight, the Apps launcher or Finder — it shows
up as an icon in the menu bar (no Dock icon). To start it with your Mac:
System Settings → General → Login Items → `+` → Screen Dimmer.

**Windows** (x64 and ARM64): run `Screen-Dimmer-<version>-win.exe` (one
installer for both) or the `-win-x64` / `-win-arm64` one. The
installer is not code-signed yet, so SmartScreen may ask you to confirm
(More info → Run anyway). The app lives in the system tray.

**Updates** install themselves (from 1.2.0 on): the app checks the latest
GitHub release 10 s after launch and then every 6 hours, downloads a newer
version in the background and installs it when you quit — or right away via
the tray menu → "Restart to update to …". "Check for updates…" in the same
menu checks on demand.

## Develop

```bash
npm install
npm start              # run from source
npm run package:dir    # unpacked build for this machine in dist/
npm run icon           # regenerate build/icon.png and assets/trayColor*.png
```

## Release

1. Bump `version` in `package.json` (`npm install --package-lock-only`), commit, push.
2. **macOS** — on a Mac with a Developer ID Application certificate:

   ```bash
   UPLOAD_RELEASE=1 \
   MAC_CERT_P12=~/secrets/Certificates-1.p12 MAC_CERT_PASSWORD=... \
   APPLE_API_KEY=~/secrets/AuthKey_XXXX.p8 APPLE_API_KEY_ID=XXXX APPLE_API_ISSUER=<uuid> \
   npm run release:mac
   ```

   Builds the universal DMG + ZIP, signs, notarizes, staples and uploads them,
   with the ZIP blockmap and the `latest-mac.yml` update feed, to a draft
   `v<version>` release.
3. **Windows** — run the **Release (Windows)** GitHub Action; it uploads the
   installers, their blockmaps and the `latest.yml` update feed to the same
   release. Add the `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD`
   secrets to sign it.
4. Publish: `gh release edit v<version> --draft=false --latest`. Installed
   apps pick the update up from the published release's `latest*.yml`; a
   release without them (1.1.0 and older) is invisible to the updater.

## Usage

- **Move** — drag the bar anywhere except its controls
  (or use the arrow keys, `Shift`+arrows = 1 px).
- **Resize** — drag the bottom-right corner handle.
- **Full screen** — the `⤢` button, a double-click on the bar,
  `⌘⇧F` / `Ctrl+Shift+F`, or the tray menu. The whole display below the menu
  bar is dimmed (the Dock stays clickable) and the bar moves under the menu
  bar. Press again (`⤡`) to return to the previous size and position.
- **Attach to a window** — the `📌` button attaches the overlay to the
  frontmost window under it (or pick one in the tray menu → "Attach to
  window"). The overlay then dims exactly that window, follows it when it
  moves or resizes, and hides while the window's app is in the background,
  minimized or on another Space. The bar sits just above the window (below it,
  or inside at the top when there is no room); dragging the bar (or the arrow
  keys) moves the attached window itself. On macOS that needs the
  Accessibility permission — the first drag asks for it (System Settings →
  Privacy & Security → Accessibility → Screen Dimmer). Click `📌` again, choose
  "Detach from window" in the tray menu or turn on full screen to return to the
  normal rectangle; closing the window detaches it too. The attachment is not
  kept after a restart. On macOS the window list shows app names only, plus
  titles when Screen Dimmer has the Screen Recording permission.
- **Opacity** — the slider in the bar (5–95%) or the tray menu (20/40/60/80/95%).
- **Click-through** — the dimmed area always lets clicks through to the apps
  underneath. The `⊘` button (or `⌘⇧P` / `Ctrl+Shift+P`) makes the bar
  click-through as well (the bar fades); turn it off with `⌘⇧P` /
  `Ctrl+Shift+P` or the tray menu. It is always off after a restart.
- **Show / hide** — click the menu bar / tray icon (a monitor with a moon), press
  `Esc`, or `⌘⇧D` / `Ctrl+Shift+D`. Right-click (or `Ctrl`+click) the icon
  for the menu: opacity, full screen, pass-through, reset position, quit.
- **Quit** — the `✕` button in the bar or "Quit" in the tray menu.

Position, size, opacity and full-screen mode persist between launches
(`~/Library/Application Support/Screen Dimmer/dimmer-state.json` on macOS).
On macOS the app lives in the menu bar only (no Dock icon).

## Structure

The overlay is made of three windows, so the interactive parts never switch
between click-through and interactive mode (on macOS that switch races and
some clicks fall through to the window underneath).

| File                              | Purpose                                                       |
| --------------------------------- | ------------------------------------------------------------- |
| `main.js`                         | the three windows, tray, IPC, global shortcuts, state, displays |
| `updater.js`                      | auto-update from GitHub releases (`electron-updater`)         |
| `windows.js`                      | other apps' windows: list, bounds, frontmost (macOS / Windows FFI) |
| `preload.js`                      | safe renderer ↔ main bridge (`contextBridge`)                 |
| `dim.html` / `dim.js`             | the dimming layer — always click-through                      |
| `bar.html` / `bar.css` / `bar.js` | the control bar: drag, opacity, buttons, keyboard             |
| `grip.html` / `grip.js`           | the resize handle in the bottom-right corner                  |
| `assets/trayTemplate*.png`        | menu bar icon (PNG: `nativeImage` can't decode SVG)           |
| `assets/trayColor*.png`           | tray icon for Windows (a template icon is invisible there)    |
| `build/icon.png`                  | app icon source (generated by `scripts/make-icon.js`)         |
| `build/entitlements.mac*.plist`   | hardened-runtime entitlements for the signed macOS build      |
| `scripts/release-mac.sh`          | build, sign, notarize and upload the macOS release            |
| `.github/workflows/release-windows.yml` | build and upload the Windows installer                  |

## Implementation notes

- Windows: `transparent: true`, `frame: false`, `hasShadow: false`,
  `setAlwaysOnTop(true, 'screen-saver')` — above regular windows.
- `dimWin.setIgnoreMouseEvents(true)` — the dim layer never takes the mouse;
  the bar and the handle are interactive unless pass-through is on.
- Dragging is manual: `bar.js` sends the new position (once per frame),
  `main.js` moves only `dimWin`, and the bar and the handle are its child
  windows (`parent`), so macOS moves them atomically with no lag. Native
  `-webkit-app-region: drag` is not used: it moved only the bar and the rest
  caught up a frame later via the `move` event.
- `acceptFirstMouse: true` — the app is never active, so the first click must
  reach the control instead of only activating the window.
- Pass-through is not persisted (otherwise the bar stays unclickable after a
  restart); while it is on, the bar is semi-transparent.
- Resizing is manual (`screenX/screenY` → `setBounds`), because the system
  resize of transparent frameless windows is unreliable.
- Full screen keeps the normal rectangle in memory and lays the windows out
  over the display's area below the menu bar (macOS won't place a window over
  the menu bar).
- Attaching uses `koffi` (FFI, prebuilt binaries, nothing to compile) to call
  `CGWindowListCopyWindowInfo` on macOS and `EnumWindows` /
  `DwmGetWindowAttribute` on Windows. While attached, `main.js` polls the
  window ~30 times a second (4 while it is hidden). "Active" means the
  window's app is the frontmost app, so its own dialogs don't hide the overlay.
  Dragging the attached window sets its position through the Accessibility
  API on macOS (`AXPosition`, element found via `_AXUIElementGetWindow`) and
  `SetWindowPos` on Windows; the overlay moves at once and ignores the lagging
  window list for 400 ms after each step.
  The universal macOS build needs `mac.x64ArchFiles` for koffi's per-arch
  `.node` files; the other platforms' binaries are excluded from the package.
- Multi-monitor: the size is clamped to the display's work area; saved bounds
  and arrow-key nudges are checked against the connected displays, and the
  overlay comes back on screen after a monitor is unplugged.
