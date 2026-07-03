// squad-overlay — Electron main process
// Creates two windows:
//   1. control  — a small normal window for room setup (create/join, devices, name)
//   2. overlay  — frameless, transparent, always-on-top strip of webcam tiles
// Global hotkeys:
//   Ctrl+Shift+O  toggle overlay visibility
//   Ctrl+Shift+M  toggle click-through (mouse events pass to the game)
//
// IMPORTANT: this app never touches any game process. It is a plain OS window.

const { app, BrowserWindow, globalShortcut, ipcMain, screen } = require("electron");
const path = require("path");

// If the overlay renders as a black box on your GPU/driver combo,
// run `npm run start:soft`, or uncomment the next line:
// app.disableHardwareAcceleration();

let controlWin = null;
let overlayWin = null;
let clickThrough = false;

function createControlWindow() {
  controlWin = new BrowserWindow({
    width: 420,
    height: 560,
    resizable: false,
    title: "squad-overlay — control",
    backgroundColor: "#101418",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  controlWin.setMenuBarVisibility(false);
  controlWin.loadFile(path.join(__dirname, "control.html"));

  controlWin.on("closed", () => {
    controlWin = null;
    // Closing control closes everything — the overlay alone is not useful.
    if (overlayWin && !overlayWin.isDestroyed()) overlayWin.close();
  });
}

function createOverlayWindow() {
  const { workArea } = screen.getPrimaryDisplay();
  const width = 240;
  const height = Math.min(820, workArea.height - 40);

  overlayWin = new BrowserWindow({
    width,
    height,
    x: workArea.x + workArea.width - width - 8,
    y: workArea.y + Math.round((workArea.height - height) / 2),
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    skipTaskbar: true,
    focusable: true,
    alwaysOnTop: true,
    // Don't show on creation. On Windows a transparent window shown before its
    // first paint locks in an opaque (black) backdrop — wait for 'ready-to-show'.
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false, // keep video smooth while the game has focus
    },
  });

  // 'screen-saver' keeps it above borderless-windowed games.
  overlayWin.setAlwaysOnTop(true, "screen-saver");
  overlayWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWin.loadFile(path.join(__dirname, "overlay.html"));

  // Show only after the renderer has painted a transparent frame, and use
  // showInactive so the overlay never steals focus from the game.
  overlayWin.once("ready-to-show", () => {
    overlayWin.showInactive();
  });

  overlayWin.on("closed", () => {
    overlayWin = null;
  });
}

function setClickThrough(enabled) {
  clickThrough = enabled;
  if (!overlayWin || overlayWin.isDestroyed()) return;
  // forward:true keeps hover events flowing so the UI can still react visually.
  overlayWin.setIgnoreMouseEvents(enabled, { forward: true });
  overlayWin.webContents.send("overlay:click-through", enabled);
  if (controlWin && !controlWin.isDestroyed()) {
    controlWin.webContents.send("overlay:click-through", enabled);
  }
}

function registerHotkeys() {
  // CommandOrControl = Ctrl on Windows/Linux, Cmd on macOS.
  globalShortcut.register("CommandOrControl+Shift+O", () => {
    if (!overlayWin || overlayWin.isDestroyed()) return;
    overlayWin.isVisible() ? overlayWin.hide() : overlayWin.showInactive();
  });
  globalShortcut.register("CommandOrControl+Shift+M", () => {
    setClickThrough(!clickThrough);
  });
}

// ---- IPC: control window <-> overlay window relay -------------------------
// The overlay window owns the camera + all WebRTC peers.
// The control window is just a remote control.

const toOverlay = (channel) => {
  ipcMain.on(channel, (_evt, payload) => {
    if (overlayWin && !overlayWin.isDestroyed()) {
      overlayWin.webContents.send(channel, payload);
    }
  });
};
["room:create", "room:join", "room:leave", "media:set-device", "media:toggle-mute"].forEach(toOverlay);

const toControl = (channel) => {
  ipcMain.on(channel, (_evt, payload) => {
    if (controlWin && !controlWin.isDestroyed()) {
      controlWin.webContents.send(channel, payload);
    }
  });
};
["status:update", "status:room", "status:peers", "status:error"].forEach(toControl);

ipcMain.on("overlay:set-click-through", (_evt, enabled) => setClickThrough(!!enabled));

app.whenReady().then(() => {
  createControlWindow();
  createOverlayWindow();
  registerHotkeys();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createControlWindow();
      createOverlayWindow();
    }
  });
});

app.on("will-quit", () => globalShortcut.unregisterAll());
app.on("window-all-closed", () => app.quit());
