const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  screen,
  nativeImage,
  Notification,
  globalShortcut,
} = require('electron');
const path = require('path');
const fs = require('fs');
const updater = require('./updater');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.setName('Screen Dimmer');

  // Three windows instead of one, so the interactive parts NEVER toggle
  // between click-through and interactive (that toggle races on macOS and
  // lets every other click fall through to the app underneath):
  //   dimWin  - the dark overlay, ALWAYS click-through
  //   barWin  - the control bar, ALWAYS interactive
  //   gripWin - the resize handle, ALWAYS interactive
  const BAR_H = 42;
  const GRIP = 24;
  const MIN_W = 480;
  const MIN_H = 80;
  const BAR_MIN_W = 440; // narrowest bar that still fits all its controls
  const TRACK_MS = 33; // follow the attached window ~30 times a second
  const TRACK_IDLE_MS = 250; // ...and slower while it is hidden or in the background

  const STATE_FILE = path.join(app.getPath('userData'), 'dimmer-state.json');

  let dimWin, barWin, gripWin;
  let tray = null;
  let saveTimer = null;
  let layoutLock = false;
  let master = null; // dim rectangle {x, y, w, h}
  let wm = null; // ./windows.js, loaded once the app is ready
  // window the overlay is attached to: {id, pid, owner, title, bounds, front, visible}
  let target = null;
  let trackTimer = null;
  let userHidden = false; // hidden by the user (vs auto-hidden while attached)
  // while the bar drags the attached window, the window list lags behind the
  // positions we set: ignore its bounds until the drag settles
  let movingTargetUntil = 0;
  let askedForAccess = false;

  const defaultState = () => ({ opacity: 0.6, passthrough: false, full: false });

  function loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      const s = { ...defaultState(), ...raw };
      // pass-through makes the bar unclickable; never start in that mode
      s.passthrough = false;
      // window ids don't survive a restart: always start detached
      delete s.attached;
      delete s.clickThrough;
      delete s.blur; // removed feature
      return s;
    } catch {
      return defaultState();
    }
  }

  let state = loadState();

  function saveStateDebounced() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveStateNow, 400);
  }

  function saveStateNow() {
    try {
      if (master) state.bounds = { x: master.x, y: master.y, width: master.w, height: master.h };
      const { passthrough, attached, ...persisted } = state;
      fs.writeFileSync(STATE_FILE, JSON.stringify(persisted, null, 2));
    } catch (err) {
      console.error('Failed to save state:', err);
    }
  }

  // ---------- layout ----------

  function sanitizeBounds(b) {
    if (!b || !b.width || !b.height) return null;
    const { x, y, width: w, height: h } = b;
    const display = screen.getAllDisplays().find(
      (d) =>
        x < d.bounds.x + d.bounds.width &&
        x + w > d.bounds.x &&
        y < d.bounds.y + d.bounds.height &&
        y + h > d.bounds.y
    );
    return display ? { x, y, w, h } : null;
  }

  function defaultBounds() {
    const p = screen.getCursorScreenPoint();
    const wa = screen.getDisplayNearestPoint(p).workArea;
    const w = Math.min(560, Math.round(wa.width * 0.6));
    const h = Math.min(360, Math.round(wa.height * 0.6));
    return {
      x: Math.round(wa.x + (wa.width - w) / 2),
      y: Math.round(wa.y + (wa.height - h) / 2),
      w,
      h,
    };
  }

  // display the overlay lives on (by the centre of its normal rectangle)
  function currentDisplay() {
    return screen.getDisplayNearestPoint({
      x: Math.round(master.x + master.w / 2),
      y: Math.round(master.y + master.h / 2),
    });
  }

  function layout() {
    if (!dimWin || !barWin || !gripWin) return;
    layoutLock = true;
    try {
      if (target) {
        layoutAttached();
        return;
      }
      if (state.full) {
        // dim the whole display below the menu bar (macOS won't place a
        // window over it anyway), Dock included - the dim layer is
        // click-through, so the Dock stays usable. `master` keeps the normal
        // rectangle to come back to.
        const d = currentDisplay();
        const top = d.workArea.y;
        dimWin.setBounds({
          x: d.bounds.x,
          y: top,
          width: d.bounds.width,
          height: d.bounds.y + d.bounds.height - top,
        });
        barWin.setBounds({ x: d.workArea.x, y: d.workArea.y, width: d.workArea.width, height: BAR_H });
        if (gripWin.isVisible()) gripWin.hide();
        return;
      }
      if (dimWin.isVisible() && !gripWin.isVisible()) gripWin.showInactive();
      dimWin.setBounds({ x: master.x, y: master.y, width: master.w, height: master.h });
      barWin.setBounds({ x: master.x, y: master.y, width: master.w, height: BAR_H });
      gripWin.setBounds({
        x: master.x + master.w - GRIP,
        y: master.y + master.h - GRIP,
        width: GRIP,
        height: GRIP,
      });
    } finally {
      layoutLock = false;
    }
  }

  // dim the attached window exactly; the bar goes just above it (or below,
  // or inside at the top when the window fills the screen), so it doesn't
  // cover the window's own title bar / tabs
  function layoutAttached() {
    const b = target.bounds;
    const d = screen.getDisplayMatching(b);
    const wa = d.workArea;
    dimWin.setBounds(b);
    const w = Math.min(Math.max(b.width, BAR_MIN_W), wa.width);
    const x = Math.min(Math.max(b.x, wa.x), wa.x + wa.width - w);
    let y;
    if (b.y - BAR_H >= wa.y) y = b.y - BAR_H;
    else if (b.y + b.height + BAR_H <= wa.y + wa.height) y = b.y + b.height;
    else y = Math.max(b.y, wa.y);
    barWin.setBounds({ x, y, width: w, height: BAR_H });
    if (gripWin.isVisible()) gripWin.hide();
  }

  // ---------- attach to a window of another app ----------

  const sameBounds = (a, b) =>
    a && b && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

  function targetLabel(t) {
    return t.title ? `${t.owner} — ${t.title}` : t.owner || 'window';
  }

  function attach(win) {
    if (!wm || !wm.available || !win) return false;
    target = { ...win, visible: true, front: true };
    state.full = false;
    state.attached = targetLabel(win);
    layout();
    syncVisibility();
    applyToAll();
    refreshTray();
    scheduleTrack(0);
    return true;
  }

  // the frontmost window under the middle of the overlay's rectangle
  function attachUnderOverlay() {
    if (!wm || !wm.available || !master) return false;
    let p;
    if (state.full) {
      const d = currentDisplay();
      p = { x: d.workArea.x + d.workArea.width / 2, y: d.workArea.y + d.workArea.height / 2 };
    } else {
      p = { x: master.x + master.w / 2, y: master.y + master.h / 2 };
    }
    return attach(wm.windowAt({ x: Math.round(p.x), y: Math.round(p.y) }));
  }

  function detach() {
    if (!target) return;
    clearTimeout(trackTimer);
    trackTimer = null;
    target = null;
    delete state.attached;
    // displays may have changed while attached
    if (master) {
      master = sanitizeBounds({ x: master.x, y: master.y, width: master.w, height: master.h }) || defaultBounds();
    }
    layout();
    syncVisibility();
    applyToAll();
    refreshTray();
  }

  function toggleAttach() {
    if (target) {
      detach();
      return true;
    }
    return attachUnderOverlay();
  }

  function scheduleTrack(ms) {
    clearTimeout(trackTimer);
    trackTimer = setTimeout(track, ms);
  }

  function track() {
    trackTimer = null;
    if (!target) return;
    let r;
    try {
      r = wm.track(target.id);
    } catch (err) {
      console.error('Window tracking failed:', err);
      r = { gone: true };
    }
    if (r.gone) {
      detach(); // the window was closed: back to the normal rectangle
      return;
    }
    const wasShown = shouldShow();
    target.visible = !!r.visible;
    if (r.visible) {
      if (r.front !== null && r.front !== undefined) target.front = r.front;
      if (Date.now() >= movingTargetUntil && !sameBounds(r.bounds, target.bounds)) {
        target.bounds = r.bounds;
        if (shouldShow()) layout();
      }
    }
    if (shouldShow() !== wasShown) {
      if (shouldShow()) layout();
      syncVisibility();
    }
    scheduleTrack(shouldShow() ? TRACK_MS : TRACK_IDLE_MS);
  }

  // ---------- windows ----------

  function makeWindow(opts) {
    const w = new BrowserWindow({
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      // the app is never active (tray-only, windows shown inactive); without
      // this macOS spends the first click on activating the window
      acceptFirstMouse: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
      ...opts,
    });
    w.setAlwaysOnTop(true, 'screen-saver');
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    return w;
  }

  function createWindows() {
    master = sanitizeBounds(state.bounds) || defaultBounds();

    dimWin = makeWindow({ x: master.x, y: master.y, width: master.w, height: master.h, movable: false, title: 'Screen Dimmer' });
    // bar & grip are child windows of the dim layer: macOS moves children
    // together with the parent atomically, so nothing lags behind on drag
    barWin = makeWindow({
      parent: dimWin,
      x: master.x, y: master.y, width: master.w, height: BAR_H,
      movable: false, title: 'Screen Dimmer',
    });
    gripWin = makeWindow({
      parent: dimWin,
      x: master.x + master.w - GRIP,
      y: master.y + master.h - GRIP,
      width: GRIP, height: GRIP,
      movable: false, title: 'Screen Dimmer',
    });

    // the dim layer never takes the mouse
    dimWin.setIgnoreMouseEvents(true, { forward: true });

    dimWin.loadFile('dim.html');
    barWin.loadFile('bar.html');
    gripWin.loadFile('grip.html');

    const ready = [dimWin, barWin, gripWin].map(
      (w) => new Promise((res) => w.once('ready-to-show', res))
    );
    Promise.all(ready).then(() => {
      syncVisibility();
      applyPassthrough();
      applyToAll();
    });

    for (const w of [dimWin, barWin, gripWin]) {
      w.on('moved', saveStateDebounced);
      w.on('resized', saveStateDebounced);
      w.on('close', saveStateNow);
    }
  }

  // ---------- state ----------

  function applyPassthrough() {
    if (barWin && !barWin.isDestroyed())
      barWin.setIgnoreMouseEvents(!!state.passthrough, { forward: true });
    if (gripWin && !gripWin.isDestroyed())
      gripWin.setIgnoreMouseEvents(!!state.passthrough, { forward: true });
  }

  function applyToAll() {
    for (const w of [dimWin, barWin]) {
      if (w && !w.isDestroyed()) w.webContents.send('apply', state);
    }
  }

  function sanitizePatch(patch) {
    const out = {};
    if (!patch || typeof patch !== 'object') return out;
    if (typeof patch.opacity === 'number' && Number.isFinite(patch.opacity))
      out.opacity = Math.min(0.95, Math.max(0.05, patch.opacity));
    if ('passthrough' in patch) out.passthrough = !!patch.passthrough;
    if ('full' in patch) out.full = !!patch.full;
    return out;
  }

  function updateState(patch) {
    const wasFull = state.full;
    const p = sanitizePatch(patch);
    // full screen and attach-to-window exclude each other
    if (p.full && target) {
      clearTimeout(trackTimer);
      trackTimer = null;
      target = null;
      delete state.attached;
      Object.assign(state, p);
      layout();
      syncVisibility();
    } else {
      Object.assign(state, p);
    }
    if (state.full !== wasFull) layout();
    applyPassthrough();
    applyToAll();
    refreshTray();
    saveStateDebounced();
  }

  // the windows are on screen unless the user hid them, or the attached
  // window is minimized / on another Space / its app is in the background
  function shouldShow() {
    if (userHidden) return false;
    if (target) return target.visible && target.front;
    return true;
  }

  function syncVisibility() {
    if (!dimWin || dimWin.isDestroyed()) return;
    const show = shouldShow();
    if (!show) {
      for (const w of [dimWin, barWin, gripWin]) if (w.isVisible()) w.hide();
      return;
    }
    layout();
    if (!dimWin.isVisible()) dimWin.showInactive();
    if (!barWin.isVisible()) barWin.showInactive();
    const grip = !state.full && !target;
    if (grip && !gripWin.isVisible()) gripWin.showInactive();
    if (!grip && gripWin.isVisible()) gripWin.hide();
    // keep stacking: dim at the bottom, bar & grip above it
    // (moveTop also orders a hidden window in, so only for the visible ones)
    barWin.moveTop();
    if (grip) gripWin.moveTop();
    // macOS re-places child windows relative to the parent when they are
    // shown again, so lay them out once more now that they are visible
    layout();
  }

  function hideAll() {
    userHidden = true;
    syncVisibility();
    refreshTray();
  }

  function showAll() {
    if (!dimWin || dimWin.isDestroyed()) return;
    userHidden = false;
    syncVisibility();
    refreshTray();
  }

  function toggleVisibility() {
    if (!dimWin || dimWin.isDestroyed()) return;
    if (userHidden) showAll();
    else hideAll();
  }

  // keep the overlay reachable after a monitor is unplugged / rearranged
  function ensureOnScreen() {
    if (!master) return;
    if (target) {
      layout(); // displays changed: re-place the bar, the dim follows the window
      return;
    }
    const ok = sanitizeBounds({ x: master.x, y: master.y, width: master.w, height: master.h });
    master = ok || defaultBounds();
    layout();
    saveStateDebounced();
  }

  function resetBounds() {
    if (!master) return;
    if (target) detach();
    state.full = false;
    applyToAll();
    refreshTray();
    master = defaultBounds();
    layout();
    saveStateDebounced();
  }

  // ---------- tray ----------

  function trayIcon() {
    // nativeImage can't decode SVG, so the icons ship as PNG (@2x is picked up
    // automatically). macOS: a black template image the menu bar tints for
    // light/dark. Windows/Linux: a colored icon, visible on any taskbar.
    if (process.platform === 'darwin') {
      const img = nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayTemplate.png'));
      img.setTemplateImage(true);
      return img;
    }
    return nativeImage.createFromPath(path.join(__dirname, 'assets', 'trayColor.png'));
  }

  const modLabel = process.platform === 'darwin' ? '⌘' : 'Ctrl';

  function menuTemplate() {
    const p = Math.round(state.opacity * 100);
    return [
      { label: 'Screen Dimmer', enabled: false },
      {
        label: 'Opacity',
        submenu: [20, 40, 60, 80, 95].map((v) => ({
          label: `${v}%`,
          type: 'radio',
          checked: p === v,
          click: () => updateState({ opacity: v / 100 }),
        })),
      },
      { type: 'separator' },
      {
        label: 'Pass-through everything (incl. bar)',
        type: 'checkbox',
        checked: !!state.passthrough,
        click: (mi) => updateState({ passthrough: mi.checked }),
      },
      {
        label: `Full screen  (${modLabel}⇧F)`,
        type: 'checkbox',
        checked: !!state.full,
        click: (mi) => updateState({ full: mi.checked }),
      },
      ...attachMenu(),
      { type: 'separator' },
      { label: 'Reset position & size', click: resetBounds },
      {
        label: isShown()
          ? `Hide  (${modLabel}⇧D)`
          : `Show  (${modLabel}⇧D)`,
        click: toggleVisibility,
      },
      {
        label: `Toggle pass-through  (${modLabel}⇧P)`,
        click: () => updateState({ passthrough: !state.passthrough }),
      },
      { type: 'separator' },
      { label: `Version ${app.getVersion()}`, enabled: false },
      ...updater.menuItems(),
      { label: 'Quit', click: () => { saveStateNow(); app.quit(); } },
    ];
  }

  function attachMenu() {
    if (!wm || !wm.available) return [];
    if (target) {
      return [
        { type: 'separator' },
        { label: `Attached to ${targetLabel(target)}`, enabled: false },
        { label: 'Detach from window', click: detach },
      ];
    }
    let wins = [];
    try {
      wins = wm.list();
    } catch (err) {
      console.error('Window list failed:', err);
    }
    // same app, no titles (macOS without Screen Recording): tell them apart
    const counts = {};
    for (const w of wins) counts[w.owner] = (counts[w.owner] || 0) + 1;
    const seen = {};
    const items = wins.slice(0, 30).map((w) => {
      seen[w.owner] = (seen[w.owner] || 0) + 1;
      let label = targetLabel(w);
      if (!w.title && counts[w.owner] > 1)
        label += `  #${seen[w.owner]} (${w.bounds.width}×${w.bounds.height})`;
      return { label, click: () => attach(w) };
    });
    return [
      { type: 'separator' },
      { label: 'Attach to window under overlay', click: attachUnderOverlay },
      {
        label: 'Attach to window',
        submenu: items.length ? items : [{ label: 'No windows found', enabled: false }],
      },
    ];
  }

  function isShown() {
    return !userHidden;
  }

  function refreshTray() {
    if (!tray) return;
    tray.setToolTip(`Screen Dimmer — ${isShown() ? 'click to hide' : 'click to show'}`);
  }

  function createTray() {
    tray = new Tray(trayIcon());
    // left click = show/hide, right click (or Ctrl+click) = menu.
    // No setContextMenu(): on macOS it would swallow the left click.
    tray.on('click', (e) => {
      if (e.ctrlKey) tray.popUpContextMenu(Menu.buildFromTemplate(menuTemplate()));
      else toggleVisibility();
    });
    tray.on('right-click', () => tray.popUpContextMenu(Menu.buildFromTemplate(menuTemplate())));
    refreshTray();
  }

  // ---------- ipc ----------

  ipcMain.handle('get-state', () => state);
  ipcMain.handle('get-rect', () => {
    if (!target) return master;
    const b = target.bounds;
    return { x: b.x, y: b.y, w: b.width, h: b.height };
  });

  ipcMain.on('update', (_e, patch) => updateState(patch));

  // drag of the bar, driven by the renderer (no native app-region drag:
  // that moves only the bar and the rest catches up a frame later)
  // drag / nudge of the attached window: move it, the overlay follows at once
  function moveTarget(x, y) {
    x = Math.round(x);
    y = Math.round(y);
    if (x === target.bounds.x && y === target.bounds.y) return;
    let r;
    try {
      r = wm.move(target, x, y);
    } catch (err) {
      console.error('Moving the window failed:', err);
      r = 'failed';
    }
    if (r === 'denied') {
      if (!askedForAccess) {
        askedForAccess = true;
        wm.requestAccess();
        if (Notification.isSupported())
          new Notification({
            title: 'Screen Dimmer',
            body: 'To drag the attached window, allow Screen Dimmer in System Settings → Privacy & Security → Accessibility.',
          }).show();
      }
      return;
    }
    if (r !== 'ok') return;
    movingTargetUntil = Date.now() + 400;
    target.bounds = { ...target.bounds, x, y };
    layout();
  }

  ipcMain.on('move-to', (_e, x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (target) {
      moveTarget(x, y);
      return;
    }
    if (!master || state.full) return;
    const next = { x: Math.round(x), y: Math.round(y), width: master.w, height: master.h };
    if (next.x === master.x && next.y === master.y) return;
    if (!sanitizeBounds(next)) return;
    master.x = next.x;
    master.y = next.y;
    if (dimWin && !dimWin.isDestroyed()) {
      layoutLock = true;
      try { dimWin.setPosition(master.x, master.y); } finally { layoutLock = false; }
    }
    saveStateDebounced();
  });

  ipcMain.on('drag-end', () => { if (master) layout(); });

  ipcMain.on('nudge', (_e, dx, dy) => {
    if (target) {
      if (Number.isFinite(dx) && Number.isFinite(dy)) moveTarget(target.bounds.x + dx, target.bounds.y + dy);
      return;
    }
    if (!master || state.full) return;
    const next = { x: master.x + Math.round(dx), y: master.y + Math.round(dy), width: master.w, height: master.h };
    if (!sanitizeBounds(next)) return; // don't push it off every screen
    master.x = next.x;
    master.y = next.y;
    layout();
    saveStateDebounced();
  });

  ipcMain.on('resize-to', (_e, w, h) => {
    if (!master || state.full || target) return;
    const wa = screen
      .getDisplayNearestPoint({ x: master.x + master.w / 2, y: master.y + master.h / 2 })
      .workArea;
    w = Math.max(MIN_W, Math.min(Math.round(w), wa.width));
    h = Math.max(MIN_H, Math.min(Math.round(h), wa.height));
    let x = master.x;
    let y = master.y;
    if (x + w > wa.x + wa.width) x = wa.x + wa.width - w;
    if (y + h > wa.y + wa.height) y = wa.y + wa.height - h;
    if (x < wa.x) x = wa.x;
    if (y < wa.y) y = wa.y;
    master = { x, y, w, h };
    layout();
    saveStateDebounced();
  });

  ipcMain.handle('toggle-attach', () => toggleAttach());
  ipcMain.handle('can-attach', () => !!(wm && wm.available));

  ipcMain.on('hide', () => { if (dimWin && !dimWin.isDestroyed()) hideAll(); });
  ipcMain.on('quit', () => { saveStateNow(); app.quit(); });

  // ---------- lifecycle ----------

  app.whenReady().then(() => {
    // tray utility: no Dock icon on macOS
    if (process.platform === 'darwin' && app.dock) app.dock.hide();

    wm = require('./windows');
    createWindows();
    createTray();
    updater.init(refreshTray);

    globalShortcut.register('CommandOrControl+Shift+D', toggleVisibility);
    globalShortcut.register('CommandOrControl+Shift+F', () =>
      updateState({ full: !state.full })
    );
    globalShortcut.register('CommandOrControl+Shift+P', () =>
      updateState({ passthrough: !state.passthrough })
    );

    screen.on('display-removed', ensureOnScreen);
    screen.on('display-metrics-changed', ensureOnScreen);

    app.on('activate', () => {
      if (!dimWin || dimWin.isDestroyed()) createWindows();
      else showAll();
    });
  });

  app.on('second-instance', () => {
    if (dimWin && !dimWin.isDestroyed()) showAll();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    clearTimeout(saveTimer);
    saveStateNow();
  });

  app.on('will-quit', () => globalShortcut.unregisterAll());
}
