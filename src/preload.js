// Safe bridge between renderer windows and the main process.
const { contextBridge, ipcRenderer } = require("electron");

const SEND_CHANNELS = [
  "room:create",
  "room:join",
  "room:leave",
  "media:set-device",
  "media:toggle-mute",
  "status:update",
  "status:room",
  "status:peers",
  "status:error",
  "overlay:set-click-through",
];

const RECEIVE_CHANNELS = [
  "room:create",
  "room:join",
  "room:leave",
  "media:set-device",
  "media:toggle-mute",
  "status:update",
  "status:room",
  "status:peers",
  "status:error",
  "overlay:click-through",
];

contextBridge.exposeInMainWorld("squad", {
  send: (channel, payload) => {
    if (SEND_CHANNELS.includes(channel)) ipcRenderer.send(channel, payload);
  },
  on: (channel, handler) => {
    if (!RECEIVE_CHANNELS.includes(channel)) return () => {};
    const wrapped = (_evt, payload) => handler(payload);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
});
