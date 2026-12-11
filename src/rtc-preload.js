const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('rtcBridge', {
  // Host-side APIs
  onOffer: (cb) => ipcRenderer.on('rtc-host-offer', (_e, payload) => cb(payload)),
  onStop: (cb) => ipcRenderer.on('rtc-host-stop', () => cb()),
  sendAnswer: (reqId, payload) => ipcRenderer.send('rtc-host-answer', { reqId, payload }),
  sendInput: (cmd) => ipcRenderer.send('rtc-host-input', cmd),
  getScreenSourceId: () => ipcRenderer.invoke('rtc-get-screen-source'),

  // Viewer-side APIs
  getViewerTarget: () => ipcRenderer.invoke('rtc-viewer-target'),
  sendOfferToPeer: (ip, offer) => ipcRenderer.invoke('rtc-send-offer', { ip, offer }),
  stopPeerSession: (ip) => ipcRenderer.invoke('rtc-stop-peer', ip),
  remotePower: (ip, action) => ipcRenderer.invoke('remote-power', { ip, action }),
  installVddRemote: (ip) => ipcRenderer.invoke('install-vdd-remote', ip)
});
