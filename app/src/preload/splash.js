// splash 最小 preload：只读订阅（设计 v1.4 §5.2）。
// 构建约束：不得与 index.js 共享本地模块——显式多入口下 rollup 若产共享 chunk，
// sandboxed preload 的 require 相对文件会失败；这里只允许 require('electron')。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('splashApi', {
  onStatus: (cb) => ipcRenderer.on('splash:status', (_e, text) => cb(text)),
  onFade: (cb) => ipcRenderer.on('splash:fade', () => cb())
})
