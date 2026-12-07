const {
  app,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  Notification,
  dialog,
  shell,
} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawn } = require("node:child_process");
const { BackendBridge } = require("./backend-bridge.cjs");
const isolatedProfile = process.argv.find((arg) =>
  arg.startsWith("--profile-dir="),
);
if (isolatedProfile)
  app.setPath("userData", path.resolve(isolatedProfile.slice(14)));
const root = path.resolve(__dirname, "..");
const renderer = path.join(root, "renderer/index.html");
let window = null,
  tray = null,
  bridge = null,
  current = null,
  preferences = null,
  quitting = false,
  stopping = false,
  flapNotified = false,
  backendError = "";
const labels = {
  up: "Сайты доступны",
  down: "Подтверждённый обрыв",
  warning: "Проверяем сбой",
  checking: "Первая проверка",
  paused: "Мониторинг на паузе",
};
function push(snapshot, event) {
  current = snapshot;
  backendError = "";
  updateTray();
  if (window && !window.isDestroyed())
    window.webContents.send("monitor:changed", snapshot);
  if (event === "down" || event === "up")
    notify(event === "down" ? "Связь пропала" : "Связь восстановлена", event);
  if (snapshot.flapping && !flapNotified) {
    notify("Частые обрывы: проверьте VPN-сервер или соединение.", "warning");
    flapNotified = true;
  }
  if (!snapshot.flapping) flapNotified = false;
}
function notify(body, kind) {
  if (preferences?.notify && Notification.isSupported())
    new Notification({
      title: "VpnWatch",
      body,
      icon: path.join(root, "assets/icon.png"),
      silent: true,
    }).show();
  if (
    preferences?.sound &&
    ["up", "down"].includes(kind) &&
    process.platform === "win32"
  ) {
    const alias = kind === "down" ? "SystemExclamation" : "SystemAsterisk";
    const sound = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Add-Type -AssemblyName System; [System.Media.SystemSounds]::${alias === "SystemExclamation" ? "Exclamation" : "Asterisk"}.Play()`,
      ],
      { windowsHide: true, stdio: "ignore" },
    );
    sound.on("error", () => {});
    sound.unref();
  }
}
function updateTray() {
  if (!tray) return;
  const status = backendError ? "error" : current?.status || "checking";
  const color = {
    up: "up",
    down: "down",
    warning: "warning",
    checking: "warning",
    paused: "paused",
    error: "down",
  }[status];
  tray.setImage(path.join(root, `assets/tray-${color}.ico`));
  tray.setToolTip(
    `VpnWatch — ${backendError ? "Обработчик недоступен" : labels[status]}`,
  );
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Показать окно", click: showWindow },
      {
        label:
          current?.status === "paused"
            ? "Продолжить мониторинг"
            : "Поставить на паузу",
        enabled: !!bridge && !bridge.closed,
        click: () =>
          configure({ paused: current?.status !== "paused" }).catch(showError),
      },
      { type: "separator" },
      { label: "Выход", click: quit },
    ]),
  );
}
function showError(error) {
  backendError = error.message || String(error);
  if (window && !window.isDestroyed())
    window.webContents.send("monitor:error", backendError);
  updateTray();
}
async function configure(patch) {
  const data = await bridge.request("configure", patch);
  preferences = data.preferences;
  current = data.snapshot;
  updateTray();
  return {
    ...data,
    autostart: app.getLoginItemSettings({ name: "VpnWatch" }).openAtLogin,
  };
}
function register(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame?.url !== pathToFileURL(renderer).href
    )
      throw new Error("Недопустимый источник команды.");
    return handler(...args);
  });
}
function showWindow() {
  if (quitting) return;
  if (window && !window.isDestroyed()) {
    window.show();
    window.focus();
    return;
  }
  window = new BrowserWindow({
    width: 1160,
    height: 820,
    minWidth: 760,
    minHeight: 600,
    title: "VpnWatch",
    backgroundColor: "#f7f8fa",
    icon: path.join(root, "assets/icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window.setMenuBarVisibility(false);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      window.destroy();
    }
  });
  window.on("closed", () => {
    window = null;
  });
  window.loadFile(renderer).catch(showError);
}
async function quit() {
  if (stopping) return;
  stopping = true;
  if (bridge && !(await bridge.dispose())) {
    stopping = false;
    showWindow();
    dialog.showErrorBox(
      "VpnWatch",
      "Не удалось завершить обработчик. Повторите выход.",
    );
    return;
  }
  quitting = true;
  tray?.destroy();
  window?.destroy();
  app.quit();
}
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showWindow);
  app
    .whenReady()
    .then(async () => {
      const legacy = isolatedProfile
        ? null
        : app.isPackaged
          ? path.resolve(path.dirname(app.getPath("exe")), "../..", "logs")
          : path.join(root, "logs");
      bridge = new BackendBridge({
        packaged: app.isPackaged,
        root,
        resources: process.resourcesPath,
        profile: app.getPath("userData"),
        legacy:
          legacy &&
          fs.existsSync(path.join(legacy, "..", "vpnwatch", "core.py"))
            ? legacy
            : null,
        onJob: push,
        onError: showError,
      });
      const data = await bridge.request("bootstrap");
      preferences = data.preferences;
      current = data.snapshot;
      register("app:bootstrap", async () => ({
        ...(await bridge.request("bootstrap")),
        autostart: app.getLoginItemSettings({ name: "VpnWatch" }).openAtLogin,
        backend_error: backendError,
      }));
      register("preferences:save", configure);
      register("monitor:pause", () => configure({ paused: true }));
      register("monitor:resume", () => configure({ paused: false }));
      register("logs:open", async () => {
        const folder = path.join(app.getPath("userData"), "logs");
        fs.mkdirSync(folder, { recursive: true });
        const error = await shell.openPath(folder);
        if (error) throw new Error(error);
        return true;
      });
      register("history:export", async () => {
        const chosen = await dialog.showSaveDialog(window, {
          defaultPath: "VpnWatch-history.csv",
          filters: [{ name: "CSV", extensions: ["csv"] }],
        });
        if (chosen.canceled) return false;
        const rows = (await bridge.request("snapshot")).history;
        const quote = (value) =>
          '"' + String(value ?? "").replaceAll('"', '""') + '"';
        const lines = [
          ["Тип", "Начало", "Конец", "Длительность (сек)"],
          ...rows.map((row) => [
            row.type === "outage" ? "Обрыв" : "Сбой",
            row.start,
            row.end,
            row.duration.toFixed(1),
          ]),
        ];
        fs.writeFileSync(
          chosen.filePath,
          "\uFEFF" + lines.map((row) => row.map(quote).join(",")).join("\r\n"),
          "utf8",
        );
        return true;
      });
      register("autostart:set", (enabled) => {
        if (typeof enabled !== "boolean")
          throw new Error("Некорректный переключатель.");
        if (!app.isPackaged)
          throw new Error("Автозапуск настраивается из готового VpnWatch.exe.");
        app.setLoginItemSettings({
          openAtLogin: enabled,
          path: app.getPath("exe"),
          name: "VpnWatch",
        });
        return app.getLoginItemSettings({ name: "VpnWatch" }).openAtLogin;
      });
      register("window:tray", () => {
        window?.close();
        return true;
      });
      register("app:quit", () => {
        setImmediate(quit);
        return true;
      });
      tray = new Tray(path.join(root, "assets/tray-warning.ico"));
      tray.on("click", showWindow);
      updateTray();
      if (!preferences.start_minimized && !process.argv.includes("--tray"))
        showWindow();
    })
    .catch((error) => {
      dialog.showErrorBox("VpnWatch", error.message);
      quitting = true;
      app.quit();
    });
  app.on("before-quit", (event) => {
    if (!quitting) {
      event.preventDefault();
      void quit();
    }
  });
  app.on("window-all-closed", () => {});
}
