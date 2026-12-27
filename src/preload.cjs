const { contextBridge, ipcRenderer } = require('electron');
const subscribe = channel => callback => {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};
contextBridge.exposeInMainWorld('liveComments', {
  getState: () => ipcRenderer.invoke('get-state'),
  select: id => ipcRenderer.invoke('select', id),
  hide: () => ipcRenderer.invoke('hide'),
  setAutoDisplay: enabled => ipcRenderer.invoke('auto-display', enabled),
  setReviewSeconds: seconds => ipcRenderer.invoke('review-seconds', seconds),
  setEntranceEffect: effect => ipcRenderer.invoke('entrance-effect', effect),
  setChatStream: settings => ipcRenderer.invoke('chat-stream-settings', settings),
  setOutputMode: mode => ipcRenderer.invoke('output-mode', mode),
  setAccentColor: color => ipcRenderer.invoke('accent-color', color),
  setCommentLayout: (layout, persist = true) => ipcRenderer.invoke('comment-layout', layout, persist),
  setBlocked: (id, blocked) => ipcRenderer.invoke('block-comment', id, blocked),
  add: comment => ipcRenderer.invoke('add', comment),
  demo: () => ipcRenderer.invoke('demo'),
  setDisplay: id => ipcRenderer.invoke('display', id),
  setFontSize: size => ipcRenderer.invoke('font', size),
  connect: options => ipcRenderer.invoke('youtube-connect', options),
  disconnect: () => ipcRenderer.invoke('youtube-disconnect'),
  saveKey: key => ipcRenderer.invoke('save-key', key),
  deleteKey: () => ipcRenderer.invoke('delete-key'),
  setReactionsEnabled: enabled => ipcRenderer.invoke('reactions-enabled', enabled),
  testReactions: () => ipcRenderer.invoke('reactions-test'),
  connectRelay: options => ipcRenderer.invoke('relay-connect', options),
  disconnectRelay: () => ipcRenderer.invoke('relay-disconnect'),
  createRoom: () => ipcRenderer.invoke('relay-create-room'),
  returnsToRoom: url => ipcRenderer.invoke('relay-returns-to-room', url),
  parseVideo: value => ipcRenderer.invoke('viewer-video-parse', value),
  setVideo: value => ipcRenderer.invoke('viewer-video', value),
  copyViewerUrl: () => ipcRenderer.invoke('relay-copy-url'),
  onState: subscribe('state'),
  onReactions: subscribe('reactions'),
  onOverlay: subscribe('overlay'),
});
