// Auto-update from GitHub releases (electron-updater).
// The feed is the `latest-mac.yml` / `latest.yml` file of the latest
// published release; electron-builder writes it next to the build and the
// release scripts upload it. Updates download in the background and install
// on quit, or right away from the tray menu ("Restart to update").
//
// Only in the packaged app: an unpacked `npm start` has no app-update.yml.

const { app, Notification } = require('electron');

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 10 * 1000;

let autoUpdater = null;
let status = 'idle'; // idle | checking | downloading | ready | latest | error
let newVersion = null;
let manual = false; // the last check was started from the tray menu
let onChange = () => {};

function set(next, version) {
  status = next;
  if (version) newVersion = version;
  onChange();
}

function notify(body) {
  if (Notification.isSupported()) new Notification({ title: 'Screen Dimmer', body, silent: true }).show();
}

function check(fromMenu = false) {
  if (!autoUpdater || status === 'checking' || status === 'downloading' || status === 'ready') return;
  manual = fromMenu;
  autoUpdater.checkForUpdates().catch(() => {}); // reported via the 'error' event
}

function init(changed) {
  if (changed) onChange = changed;
  if (!app.isPackaged) return;
  ({ autoUpdater } = require('electron-updater'));
  autoUpdater.logger = console;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => set('checking'));
  autoUpdater.on('update-available', (info) => set('downloading', info.version));
  autoUpdater.on('update-not-available', () => {
    set('latest');
    if (manual) notify(`You have the latest version (${app.getVersion()}).`);
  });
  autoUpdater.on('update-downloaded', (info) => {
    set('ready', info.version);
    notify(`Version ${info.version} is ready. It installs when you quit, or now from the tray menu.`);
  });
  autoUpdater.on('error', (err) => {
    console.error('Update failed:', err);
    set('error');
    if (manual) notify('Could not check for updates. Try again later.');
  });

  setTimeout(() => check(), FIRST_CHECK_MS);
  setInterval(() => check(), CHECK_EVERY_MS);
}

function install() {
  if (status !== 'ready') return;
  // silent re-install on Windows, then start the new version
  autoUpdater.quitAndInstall(true, true);
}

// items for the tray menu
function menuItems() {
  if (!autoUpdater) return [];
  if (status === 'ready')
    return [{ label: `Restart to update to ${newVersion}`, click: install }];
  if (status === 'downloading')
    return [{ label: `Downloading ${newVersion}…`, enabled: false }];
  if (status === 'checking')
    return [{ label: 'Checking for updates…', enabled: false }];
  return [{ label: 'Check for updates…', click: () => check(true) }];
}

module.exports = { init, menuItems };
