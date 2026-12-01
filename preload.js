const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pet', {
  onActivity: (cb) => ipcRenderer.on('activity', (_e, type) => cb(type)),
  onPetSize: (cb) => ipcRenderer.on('pet-size', (_e, px) => cb(px)),
  onUpdateProgress: (cb) => ipcRenderer.on('update-progress', (_e, p) => cb(p)),
  onScreenLock: (cb) => ipcRenderer.on('screen-lock', (_e, locked) => cb(locked)),
  onRoam: (cb) => ipcRenderer.on('roam', (_e, geo) => cb(geo)),
  roam: (on) => ipcRenderer.send('roam', on),
  roamReady: () => ipcRenderer.send('roam-ready'),
  onRoamGeo: (cb) => ipcRenderer.on('roam-geo', (_e, geo) => cb(geo)),
  deskDrag: (on) => ipcRenderer.send('desk-drag', on),
  deskMove: (dx, dy) => ipcRenderer.send('desk-move', { dx, dy }),
  fit: (height) => ipcRenderer.send('fit', height),
  notify: (title, body) => ipcRenderer.send('notify', { title, body }),
  quit: () => ipcRenderer.send('quit'),
  status: () => ipcRenderer.invoke('status'),
  askAccessibility: () => ipcRenderer.send('ask-accessibility'),
  onAccessibilityGranted: (cb) => ipcRenderer.on('accessibility-granted', () => cb()),
  onOpenSide: (cb) => ipcRenderer.on('open-side', (_e, which) => cb(which)),
  openLink: (key) => ipcRenderer.send('open-link', key),
  shareImage: (dataUrl) => ipcRenderer.invoke('share-image', dataUrl),
});
