// Native window list of OTHER apps (Electron has no API for it).
// macOS: CoreGraphics CGWindowListCopyWindowInfo; Windows: user32/dwmapi.
// Called through koffi (FFI), so nothing has to be compiled.
//
// Exports:
//   available            - false on unsupported platforms or when FFI fails
//   list()               - visible normal windows, front to back:
//                          [{ id, pid, owner, title, bounds: {x, y, width, height} }]
//                          bounds are in Electron screen coordinates (DIP)
//   windowAt(point)      - frontmost window of list() containing the point
//   move(win, x, y)      - move the window's top-left corner to x, y (DIP);
//                          'ok' | 'denied' (no Accessibility permission on
//                          macOS) | 'failed'
//   requestAccess()      - macOS: show the system Accessibility prompt
//   track(id)            - { gone: true }              the window was closed
//                          { visible: false }          minimized / other Space
//                          { visible: true, bounds, front }
//                          front: the window's app is the frontmost app;
//                          null = can't tell (our own app is in the
//                          foreground), keep the previous value

const OWN_PID = process.pid;
const MIN_SIZE = 40;

function unsupported() {
  return {
    available: false,
    list: () => [],
    windowAt: () => null,
    track: () => ({ gone: true }),
    move: () => 'failed',
    requestAccess: () => {},
  };
}

function contains(b, p) {
  return p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
}

// ---------------------------------------------------------------- macOS ----

function macImpl() {
  const koffi = require('koffi');
  const cf = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');
  const cg = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');

  const CGRect = koffi.struct('CGRect', { x: 'double', y: 'double', width: 'double', height: 'double' });

  const CGWindowListCopyWindowInfo = cg.func('void *CGWindowListCopyWindowInfo(uint32_t option, uint32_t relativeToWindow)');
  const CGRectMakeWithDictionaryRepresentation = cg.func('bool CGRectMakeWithDictionaryRepresentation(void *dict, _Out_ CGRect *rect)');
  const CFArrayGetCount = cf.func('long CFArrayGetCount(void *arr)');
  const CFArrayGetValueAtIndex = cf.func('void *CFArrayGetValueAtIndex(void *arr, long idx)');
  const CFDictionaryGetValue = cf.func('void *CFDictionaryGetValue(void *dict, void *key)');
  const CFNumberGetValue = cf.func('bool CFNumberGetValue(void *num, int type, _Out_ int64_t *value)');
  const CFNumberGetDoubleValue = cf.func('CFNumberGetValue', 'bool', ['void *', 'int', koffi.out(koffi.pointer('double'))]);
  const CFStringGetLength = cf.func('long CFStringGetLength(void *str)');
  const CFStringGetCString = cf.func('bool CFStringGetCString(void *str, _Out_ uint8_t *buf, long size, uint32_t enc)');
  const CFStringCreateWithCString = cf.func('void *CFStringCreateWithCString(void *alloc, const char *s, uint32_t enc)');
  const CFRelease = cf.func('void CFRelease(void *obj)');
  const CFRetain = cf.func('void *CFRetain(void *obj)');

  const UTF8 = 0x08000100;
  const kCFNumberSInt64Type = 4;
  const kCFNumberDoubleType = 13;
  const ON_SCREEN_ONLY = 1 << 0;
  const ALL = 0;
  const EXCLUDE_DESKTOP = 1 << 4;

  // the key constants hold their own names, so equal CFStrings work as keys
  const key = (s) => CFStringCreateWithCString(null, s, UTF8);
  const K = {
    number: key('kCGWindowNumber'),
    pid: key('kCGWindowOwnerPID'),
    owner: key('kCGWindowOwnerName'),
    name: key('kCGWindowName'),
    layer: key('kCGWindowLayer'),
    bounds: key('kCGWindowBounds'),
    alpha: key('kCGWindowAlpha'),
  };

  function int(dict, k) {
    const v = CFDictionaryGetValue(dict, k);
    if (!v) return null;
    const out = [0];
    return CFNumberGetValue(v, kCFNumberSInt64Type, out) ? Number(out[0]) : null;
  }

  function dbl(dict, k) {
    const v = CFDictionaryGetValue(dict, k);
    if (!v) return null;
    const out = [0];
    return CFNumberGetDoubleValue(v, kCFNumberDoubleType, out) ? out[0] : null;
  }

  function str(dict, k) {
    const v = CFDictionaryGetValue(dict, k);
    if (!v) return '';
    const size = CFStringGetLength(v) * 4 + 1;
    const buf = Buffer.alloc(size);
    if (!CFStringGetCString(v, buf, size, UTF8)) return '';
    const end = buf.indexOf(0);
    return buf.toString('utf8', 0, end < 0 ? size : end);
  }

  function rect(dict) {
    const v = CFDictionaryGetValue(dict, K.bounds);
    if (!v) return null;
    const r = {};
    if (!CGRectMakeWithDictionaryRepresentation(v, r)) return null;
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
  }

  // read the raw list; `full` adds owner/title (skipped on the hot path)
  function read(option, relativeTo, full) {
    const arr = CGWindowListCopyWindowInfo(option, relativeTo);
    if (!arr) return [];
    try {
      const out = [];
      const n = CFArrayGetCount(arr);
      for (let i = 0; i < n; i++) {
        const d = CFArrayGetValueAtIndex(arr, i);
        const w = {
          id: int(d, K.number),
          pid: int(d, K.pid),
          layer: int(d, K.layer),
          alpha: dbl(d, K.alpha),
          bounds: rect(d),
        };
        if (full) {
          w.owner = str(d, K.owner);
          w.title = str(d, K.name); // empty without the Screen Recording permission
        }
        out.push(w);
      }
      return out;
    } finally {
      CFRelease(arr);
    }
  }

  function isNormal(w) {
    return (
      w.layer === 0 &&
      w.pid !== OWN_PID &&
      w.alpha !== 0 &&
      w.bounds &&
      w.bounds.width >= MIN_SIZE &&
      w.bounds.height >= MIN_SIZE
    );
  }

  function list() {
    return read(ON_SCREEN_ONLY | EXCLUDE_DESKTOP, 0, true)
      .filter(isNormal)
      .map(({ id, pid, owner, title, bounds }) => ({ id, pid, owner, title, bounds }));
  }

  function track(id) {
    const wins = read(ON_SCREEN_ONLY | EXCLUDE_DESKTOP, 0, false).filter(isNormal);
    const idx = wins.findIndex((w) => w.id === id);
    if (idx < 0) {
      // not on screen: closed, or minimized / hidden / on another Space
      // (kCGWindowListOptionIncludingWindow misses minimized windows, so
      // look through the full list; this runs only at the idle poll rate)
      const exists = read(ALL, 0, false).some((w) => w.id === id);
      return exists ? { visible: false } : { gone: true };
    }
    // front = its app is the frontmost one (so a sheet, dialog or second
    // window of the same app on top doesn't hide the overlay)
    return { visible: true, bounds: wins[idx].bounds, front: wins[0].pid === wins[idx].pid };
  }

  // ---- moving: Accessibility API (needs the Accessibility permission) ----

  const ax = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices');
  const CGPoint = koffi.struct('CGPoint', { x: 'double', y: 'double' });
  const AXIsProcessTrustedWithOptions = ax.func('bool AXIsProcessTrustedWithOptions(void *options)');
  const AXUIElementCreateApplication = ax.func('void *AXUIElementCreateApplication(int pid)');
  const AXUIElementCopyAttributeValue = ax.func('int AXUIElementCopyAttributeValue(void *el, void *attr, _Out_ void **value)');
  const AXUIElementSetAttributeValue = ax.func('int AXUIElementSetAttributeValue(void *el, void *attr, void *value)');
  const AXUIElementSetMessagingTimeout = ax.func('int AXUIElementSetMessagingTimeout(void *el, float seconds)');
  const AXValueCreate = ax.func('void *AXValueCreate(int type, const CGPoint *value)');
  // private but stable (used by every window manager): AX element -> CGWindowID
  const AXUIElementGetWindow = ax.func('int _AXUIElementGetWindow(void *el, _Out_ uint32_t *id)');
  const CFDictionaryCreate = cf.func('void *CFDictionaryCreate(void *alloc, void **keys, void **values, long n, void *keyCb, void *valueCb)');

  const kAXValueCGPointType = 1;
  const AX_WINDOWS = key('AXWindows');
  const AX_POSITION = key('AXPosition');

  let axCache = { id: null, el: null }; // AX element of the last moved window

  function axWindow(win) {
    if (axCache.id === win.id && axCache.el) return axCache.el;
    if (axCache.el) CFRelease(axCache.el);
    axCache = { id: null, el: null };
    const app = AXUIElementCreateApplication(win.pid);
    if (!app) return null;
    try {
      AXUIElementSetMessagingTimeout(app, 0.25); // a hung app must not freeze the drag
      const out = [null];
      if (AXUIElementCopyAttributeValue(app, AX_WINDOWS, out) !== 0 || !out[0]) return null;
      const arr = out[0];
      try {
        const n = CFArrayGetCount(arr);
        for (let i = 0; i < n; i++) {
          const el = CFArrayGetValueAtIndex(arr, i);
          const id = [0];
          if (AXUIElementGetWindow(el, id) === 0 && id[0] === win.id) {
            axCache = { id: win.id, el: CFRetain(el) };
            return axCache.el;
          }
        }
        return null;
      } finally {
        CFRelease(arr);
      }
    } finally {
      CFRelease(app);
    }
  }

  function move(win, x, y) {
    if (!AXIsProcessTrustedWithOptions(null)) return 'denied';
    const el = axWindow(win);
    if (!el) return 'failed';
    const v = AXValueCreate(kAXValueCGPointType, { x, y });
    try {
      if (AXUIElementSetAttributeValue(el, AX_POSITION, v) === 0) return 'ok';
    } finally {
      CFRelease(v);
    }
    // stale element (the window was recreated): look it up again next time
    CFRelease(axCache.el);
    axCache = { id: null, el: null };
    return 'failed';
  }

  function requestAccess() {
    // AXIsProcessTrustedWithOptions({AXTrustedCheckOptionPrompt: true})
    // shows the system prompt and adds the app to the Accessibility list
    const keyCb = cf.symbol('kCFTypeDictionaryKeyCallBacks', 'void *');
    const valCb = cf.symbol('kCFTypeDictionaryValueCallBacks', 'void *');
    const promptKey = koffi.decode(ax.symbol('kAXTrustedCheckOptionPrompt', 'void *'), 'void *');
    const yes = koffi.decode(cf.symbol('kCFBooleanTrue', 'void *'), 'void *');
    const dict = CFDictionaryCreate(null, [promptKey], [yes], 1, keyCb, valCb);
    try {
      return AXIsProcessTrustedWithOptions(dict);
    } finally {
      CFRelease(dict);
    }
  }

  return { available: true, list, track, move, requestAccess };
}

// -------------------------------------------------------------- Windows ----

function winImpl() {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const dwm = koffi.load('dwmapi.dll');
  const kernel32 = koffi.load('kernel32.dll');

  const RECT = koffi.struct('RECT', { left: 'int32_t', top: 'int32_t', right: 'int32_t', bottom: 'int32_t' });
  // window handles travel as integers so they can be stored and compared
  const EnumProc = koffi.proto('bool __stdcall EnumWindowsProc(intptr_t hwnd, intptr_t lparam)');

  const EnumWindows = user32.func('bool __stdcall EnumWindows(EnumWindowsProc *cb, intptr_t lparam)');
  const IsWindow = user32.func('bool __stdcall IsWindow(intptr_t hwnd)');
  const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t hwnd)');
  const IsIconic = user32.func('bool __stdcall IsIconic(intptr_t hwnd)');
  const GetWindowTextW = user32.func('int __stdcall GetWindowTextW(intptr_t hwnd, _Out_ uint16_t *buf, int max)');
  const GetWindowThreadProcessId = user32.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t hwnd, _Out_ uint32_t *pid)');
  const GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t hwnd, int index)');
  const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr_t hwnd, _Out_ RECT *rect)');
  const GetForegroundWindow = user32.func('intptr_t __stdcall GetForegroundWindow()');
  const DwmGetWindowAttributeInt = dwm.func('DwmGetWindowAttribute', 'int32_t', ['intptr_t', 'uint32_t', koffi.out(koffi.pointer('int32_t')), 'uint32_t']);
  const DwmGetWindowAttributeRect = dwm.func('DwmGetWindowAttribute', 'int32_t', ['intptr_t', 'uint32_t', koffi.out(koffi.pointer(RECT)), 'uint32_t']);
  const OpenProcess = kernel32.func('intptr_t __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)');
  const QueryFullProcessImageNameW = kernel32.func('bool __stdcall QueryFullProcessImageNameW(intptr_t proc, uint32_t flags, _Out_ uint16_t *buf, _Inout_ uint32_t *size)');
  const CloseHandle = kernel32.func('bool __stdcall CloseHandle(intptr_t h)');
  const SetWindowPos = user32.func('bool __stdcall SetWindowPos(intptr_t hwnd, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)');
  const SWP_NOSIZE = 0x1;
  const SWP_NOZORDER = 0x4;
  const SWP_NOACTIVATE = 0x10;

  const GWL_EXSTYLE = -20;
  const WS_EX_TOOLWINDOW = 0x80;
  const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
  const DWMWA_CLOAKED = 14;
  const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

  const pidOf = (h) => {
    const out = [0];
    GetWindowThreadProcessId(h, out);
    return out[0];
  };

  const cloaked = (h) => {
    const out = [0];
    return DwmGetWindowAttributeInt(h, DWMWA_CLOAKED, out, 4) === 0 && out[0] !== 0;
  };

  function bounds(h) {
    // the visible frame, without the invisible resize borders of Windows 10/11
    const r = {};
    if (DwmGetWindowAttributeRect(h, DWMWA_EXTENDED_FRAME_BOUNDS, r, 16) !== 0 && !GetWindowRect(h, r))
      return null;
    // physical pixels -> DIP
    const dip = require('electron').screen.screenToDipRect(null, {
      x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top,
    });
    return { x: Math.round(dip.x), y: Math.round(dip.y), width: Math.round(dip.width), height: Math.round(dip.height) };
  }

  function title(h) {
    const buf = new Uint16Array(512);
    const n = GetWindowTextW(h, buf, buf.length);
    return Buffer.from(buf.buffer, 0, n * 2).toString('utf16le');
  }

  const exeNames = new Map();
  function owner(pid) {
    if (exeNames.has(pid)) return exeNames.get(pid);
    let name = '';
    const proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (proc) {
      const buf = new Uint16Array(1024);
      const size = [buf.length];
      if (QueryFullProcessImageNameW(proc, 0, buf, size)) {
        const full = Buffer.from(buf.buffer, 0, size[0] * 2).toString('utf16le');
        name = full.split('\\').pop().replace(/\.exe$/i, '');
      }
      CloseHandle(proc);
    }
    exeNames.set(pid, name);
    return name;
  }

  function isNormal(h) {
    if (!IsWindowVisible(h) || IsIconic(h) || cloaked(h)) return false;
    if (Number(GetWindowLongPtrW(h, GWL_EXSTYLE)) & WS_EX_TOOLWINDOW) return false;
    return pidOf(h) !== OWN_PID;
  }

  // EnumWindows goes top to bottom in z-order
  function enumerate(fn) {
    const cb = koffi.register((h) => fn(Number(h)) !== false, koffi.pointer(EnumProc));
    try {
      EnumWindows(cb, 0);
    } finally {
      koffi.unregister(cb);
    }
  }

  function list() {
    const out = [];
    enumerate((h) => {
      if (!isNormal(h)) return;
      const t = title(h);
      if (!t) return;
      const b = bounds(h);
      if (!b || b.width < MIN_SIZE || b.height < MIN_SIZE) return;
      const pid = pidOf(h);
      out.push({ id: h, pid, owner: owner(pid), title: t, bounds: b });
    });
    return out;
  }

  function track(id) {
    if (!IsWindow(id)) return { gone: true };
    if (!IsWindowVisible(id) || IsIconic(id) || cloaked(id)) return { visible: false };
    const b = bounds(id);
    if (!b) return { visible: false };
    const fg = GetForegroundWindow();
    let front = null;
    if (fg) {
      const fgPid = pidOf(fg);
      if (fgPid !== OWN_PID) front = fgPid === pidOf(id);
    }
    return { visible: true, bounds: b, front };
  }

  function move(win, x, y) {
    const h = win.id;
    const wr = {};
    const fr = {};
    if (!GetWindowRect(h, wr)) return 'failed';
    if (DwmGetWindowAttributeRect(h, DWMWA_EXTENDED_FRAME_BOUNDS, fr, 16) !== 0) Object.assign(fr, wr);
    // x, y is where the visible frame goes; SetWindowPos places the full
    // window rect, which has invisible resize borders around the frame
    const p = require('electron').screen.dipToScreenPoint({ x, y });
    const ok = SetWindowPos(h, 0, Math.round(p.x) + (wr.left - fr.left), Math.round(p.y) + (wr.top - fr.top), 0, 0,
      SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
    return ok ? 'ok' : 'failed'; // fails for windows of elevated (admin) apps
  }

  return { available: true, list, track, move, requestAccess: () => true };
}

// ----------------------------------------------------------------------------

function create() {
  try {
    let impl;
    if (process.platform === 'darwin') impl = macImpl();
    else if (process.platform === 'win32') impl = winImpl();
    else return unsupported();
    impl.windowAt = (p) => impl.list().find((w) => contains(w.bounds, p)) || null;
    return impl;
  } catch (err) {
    console.error('Window tracking is unavailable:', err);
    return unsupported();
  }
}

module.exports = create();
