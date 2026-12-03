// 启动加载小窗（splash）——设计文档：功能设计文档/启动加载界面设计.md v1.4 §5.1/§5.2/§5.5
//
// 职责：
//  - 创建 420×260 主题化小窗（无 logo：应用名+版本 / 转圈+分阶段文案）
//  - 分阶段文案推送：pendingStatus 队列 + did-finish-load flush（webContents.send 对未就绪
//    监听器不排队、直接丢——「创建后立即发」会确定性丢失首条文案）
//  - 淡出交接：dwell 350ms（让「即将就绪…」可读）→ 整窗 setOpacity 淡出 260ms → 关窗；
//    不透明窗（transparent:false）的原生底色无法用页内 CSS 淡出，故整窗透明度由主进程驱动，
//    页内 CSS 淡出（splash:fade）同步做内容 scale/opacity，两者叠加
//  - closeSplash 幂等：清 dwell/fade 定时器与动画 interval，destroyed 守卫
const path = require('node:path')
const fs = require('node:fs')
const { BrowserWindow, app } = require('electron')

// 与 styles.css Theme refinements 段同步（light L8158 / dark L8196）；改主题色时同步这里。
// 非法 theme 值回退 light（settings.load 已校验仅 dark/light，settings.js:271，双保险）。
const THEME_BG = { light: '#f8fafc', dark: '#0f172a' }

const READY_DWELL_MS = 350 // 「即将就绪…」停留时长
const FADE_STEPS = 16 // 淡出步数（16 × 16ms ≈ 256ms）
const FADE_STEP_MS = 16
const FADE_CLOSE_MS = 300 // 淡出开始后的强制关窗定时器（260 动画 + 余量，防动画停摆）

let splash = null
let splashLoaded = false
let pendingStatus = null
let dwellTimer = null
let fadeTimer = null
let fadeAnim = null
let bootLog = (msg) => console.log(`[boot] ${msg}`)

// 由 index.js 注入带 bootId/pid 的日志器（验收按 bootId 过滤）
function setBootLogger(fn) {
  if (typeof fn === 'function') bootLog = fn
}

function alive() {
  return !!(splash && !splash.isDestroyed() && splash.webContents && !splash.webContents.isDestroyed())
}

// 守卫发送：splash 渲染崩溃时 BrowserWindow 仍活、webContents 已销毁，裸 send 会抛未捕获异常
function guardedSend(channel, ...args) {
  try {
    if (alive()) splash.webContents.send(channel, ...args)
  } catch (e) {
    console.warn('[boot] splash send 失败（已忽略）:', e.message)
  }
}

function createSplash(theme, version) {
  if (splash) return // 幂等
  const bg = THEME_BG[theme] ?? THEME_BG.light
  const winIconPath = path.join(app.getAppPath(), 'build', 'icon.ico')
  splash = new BrowserWindow({
    width: 420,
    height: 260,
    frame: false,
    transparent: false, // 不透明：规避 Windows 透明窗 DWM/点击穿透问题；无外阴影
    backgroundColor: bg,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false, // 不抢焦点、不可交互；主窗口 show 时正常聚焦
    center: true,
    show: true, // 唯一允许「创建即显示」的窗口
    ...(fs.existsSync(winIconPath) ? { icon: winIconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, '../preload/splash.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  })
  splashLoaded = false
  pendingStatus = null
  splash.webContents.on('did-finish-load', () => {
    splashLoaded = true
    bootLog('splash did-finish-load')
    if (pendingStatus != null) {
      guardedSend('splash:status', pendingStatus)
      bootLog(`splash status flush text=${pendingStatus}`)
    }
  })
  // splash 渲染崩溃：直接关窗（主进程交接定时器不依赖 splash 健康）
  splash.webContents.on('render-process-gone', () => {
    bootLog('splash render-process-gone → close')
    closeSplash()
  })
  splash.on('closed', () => {
    splash = null
    splashLoaded = false
  })
  const query = { theme: THEME_BG[theme] ? theme : 'light', v: String(version || '') }
  if (process.env.ELECTRON_RENDERER_URL) {
    const u = new URL(process.env.ELECTRON_RENDERER_URL)
    u.pathname = '/splash.html'
    u.searchParams.set('theme', query.theme)
    u.searchParams.set('v', query.v)
    splash.loadURL(u.toString())
  } else {
    splash.loadFile(path.join(__dirname, '../renderer/splash.html'), { query })
  }
}

// 分阶段文案：统一入队（只留最新一条），splash 加载完成后 flush；splash 已关则 no-op
function sendStatus(text) {
  if (!splash || splash.isDestroyed()) return
  pendingStatus = text
  bootLog(`splash status queued text=${text}`)
  if (splashLoaded) {
    guardedSend('splash:status', text)
    bootLog(`splash status sent text=${text}`)
  }
}

function sendFade() {
  guardedSend('splash:fade')
}

// 淡出交接（仅 ready 路径调用）：dwell → 整窗透明度动画 + 页内 CSS 淡出 → 关窗。
// closeSplash 会清掉这里的所有定时器/interval（兜底打断时不悬空、不二次关窗）。
function beginFadeClose() {
  if (!splash || splash.isDestroyed()) return
  if (dwellTimer || fadeAnim || fadeTimer) return // 已在交接中
  dwellTimer = setTimeout(() => {
    dwellTimer = null
    sendFade()
    bootLog('fadeStart')
    let step = 0
    fadeAnim = setInterval(() => {
      step++
      try {
        if (splash && !splash.isDestroyed()) splash.setOpacity(Math.max(0, 1 - step / FADE_STEPS))
      } catch {
        /* setOpacity 个别平台不支持：安全定时器仍会关窗 */
      }
      if (step >= FADE_STEPS) {
        clearInterval(fadeAnim)
        fadeAnim = null
        closeSplash()
      }
    }, FADE_STEP_MS)
    fadeTimer = setTimeout(() => {
      fadeTimer = null
      closeSplash()
    }, FADE_CLOSE_MS)
  }, READY_DWELL_MS)
}

// 幂等关窗：清双定时器 + 动画 interval，destroy 窗口，置空引用
function closeSplash() {
  if (dwellTimer) {
    clearTimeout(dwellTimer)
    dwellTimer = null
  }
  if (fadeTimer) {
    clearTimeout(fadeTimer)
    fadeTimer = null
  }
  if (fadeAnim) {
    clearInterval(fadeAnim)
    fadeAnim = null
  }
  const had = splash
  if (splash && !splash.isDestroyed()) {
    try {
      splash.destroy()
    } catch {
      /* 已销毁 */
    }
  }
  splash = null
  splashLoaded = false
  pendingStatus = null
  if (had) bootLog('splashClosed')
}

module.exports = { THEME_BG, setBootLogger, createSplash, sendStatus, sendFade, beginFadeClose, closeSplash }
