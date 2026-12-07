const { contextBridge, ipcRenderer } = require("electron");
const call = (channel, ...args) => ipcRenderer.invoke(channel, ...args);
const subscribe = (channel, callback) => {
  const listener = (_, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};
contextBridge.exposeInMainWorld("vpnwatch", {
  bootstrap: () => call("app:bootstrap"),
  preferences: (patch) => call("preferences:save", patch),
  pause: () => call("monitor:pause"),
  resume: () => call("monitor:resume"),
  openLogs: () => call("logs:open"),
  exportHistory: () => call("history:export"),
  autostart: (enabled) => call("autostart:set", enabled),
  tray: () => call("window:tray"),
  quit: () => call("app:quit"),
  onSnapshot: (callback) => subscribe("monitor:changed", callback),
  onError: (callback) => subscribe("monitor:error", callback),
});
