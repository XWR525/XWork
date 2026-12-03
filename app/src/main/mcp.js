'use strict'

// MCP 服务器：设置侧归一化、opencode.json 投影、项目级配置检测
//
// 设计文档：功能设计文档/MCP功能设计.md（v1.8）
// 关键约束（均来自引擎 schema / 实测）：
//   - opencode.json 的 mcp / 每个 server / timeout 三处都是 additionalProperties:false，投影必须白名单
//   - 本地 server 的 command 是 argv 数组，不是 shell 字符串
//   - 服务器名会成为工具名前缀（<server>_<tool>），必须匹配 ^[A-Za-z0-9_-]{1,64}$；
//     execute 为 Code Mode 保留名
//   - 密钥不写进配置，用 {env:XWORK_MCP_<ID>_<KEY>} 占位，由主进程 spawn 时注入

const fs = require('node:fs')
const path = require('node:path')

// 与 settings.js 的 MASK 同值；渲染层只拿到这个掩码
const SECRET_MASK = '••••••'
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/
const RESERVED_NAMES = new Set(['execute'])
const ID_RE = /^xw-mcp-[a-z0-9]{1,32}$/i

// 引擎会合并的项目级配置（顺序即探测顺序；首个命中的目录仍会继续，便于报告多个文件）
const PROJECT_CONFIG_FILES = [
  path.join('.opencode', 'opencode.json'),
  path.join('.opencode', 'opencode.jsonc'),
  'opencode.json',
  'opencode.jsonc'
]

const PROTOCOLS = new Set(['legacy', 'auto', '2026-07-28'])

function genServerId() {
  return 'xw-mcp-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
}

// 名称校验：返回错误文案或空串
function validateName(name) {
  const v = String(name || '').trim()
  if (!v) return '名称不能为空'
  if (!NAME_RE.test(v)) return '名称只能包含字母、数字、下划线和连字符，长度 1–64'
  if (RESERVED_NAMES.has(v.toLowerCase())) return '名称 execute 为引擎保留名，请换一个'
  return ''
}

// 命令输入 → argv。支持单/双引号；不解释管道、重定向、变量
function parseCommandLine(text) {
  const src = String(text || '')
  const out = []
  let cur = ''
  let quote = null
  let has = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quote) {
      // 反斜杠只在转义引号/反斜杠时消耗，否则保留（Windows 路径 D:\work 不被吃掉）
      if (ch === '\\' && i + 1 < src.length && (src[i + 1] === '"' || src[i + 1] === '\\')) {
        cur += src[++i]
        has = true
      } else if (ch === quote) {
        quote = null
      } else {
        cur += ch
        has = true
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch
      has = true
    } else if (/\s/.test(ch)) {
      if (has) {
        out.push(cur)
        cur = ''
        has = false
      }
    } else {
      cur += ch
      has = true
    }
  }
  if (quote) throw new Error('引号未闭合')
  if (has) out.push(cur)
  return out
}

// 数组命令：允许直接传数组；字符串则按命令行切词
function normalizeCommand(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x)).filter((x) => x !== '')
  if (typeof raw === 'string' && raw.trim()) return parseCommandLine(raw)
  return []
}

function normalizeKvList(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const key = String(item.key || '').trim()
    if (!key) continue
    out.push({
      key,
      value: typeof item.value === 'string' ? item.value : '',
      secret: item.secret === true
    })
  }
  return out
}

function normalizeTimeout(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {}
  for (const k of ['startup', 'catalog', 'execution']) {
    const n = Number(raw[k])
    if (Number.isFinite(n) && n > 0) out[k] = Math.round(n)
  }
  return Object.keys(out).length ? out : null
}

// 合并一组键值：newValue 为掩码且同 key 已有旧值时，保留旧值（密钥不回显）
function mergeSecrets(nextList, prevList) {
  const prev = new Map((prevList || []).map((x) => [x.key, x]))
  return nextList.map((item) => {
    const old = prev.get(item.key)
    if (item.value === SECRET_MASK && old && old.value) {
      return { ...item, value: old.value, secret: true }
    }
    return item
  })
}

// 设置侧归一化：接受渲染层草稿或磁盘数据；prevList 用于保留掩码对应的旧密钥
function sanitizeServers(rawList, prevList) {
  if (!Array.isArray(rawList)) return Array.isArray(prevList) ? prevList : []
  const prevById = new Map((prevList || []).filter((s) => s && s.id).map((s) => [s.id, s]))
  const prevByName = new Map((prevList || []).filter((s) => s && s.name).map((s) => [s.name, s]))
  const out = []
  const seen = new Set()
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue
    const name = String(raw.name || '').trim()
    if (validateName(name)) continue
    if (seen.has(name)) continue
    seen.add(name)
    const prev = (raw.id && prevById.get(raw.id)) || prevByName.get(name) || null
    const type = raw.type === 'remote' ? 'remote' : 'local'
    const id = ID_RE.test(String(raw.id || '')) ? String(raw.id) : genServerId()
    const base = {
      id,
      name,
      description: String(raw.description || '').slice(0, 160),
      enabled: raw.enabled !== false,
      type,
      codemode: raw.codemode === true,
      protocol: PROTOCOLS.has(raw.protocol) ? raw.protocol : 'legacy',
      timeout: normalizeTimeout(raw.timeout)
    }
    if (type === 'local') {
      const command = normalizeCommand(raw.command)
      if (!command.length) continue // 没有命令的本地服务器不可用，直接丢弃
      Object.assign(base, {
        command,
        cwd: typeof raw.cwd === 'string' ? raw.cwd.trim() : '',
        env: mergeSecrets(normalizeKvList(raw.env), prev ? prev.env : [])
      })
    } else {
      const url = String(raw.url || '').trim()
      if (!/^https?:\/\//i.test(url)) continue
      Object.assign(base, {
        url,
        headers: mergeSecrets(normalizeKvList(raw.headers), prev ? prev.headers : [])
      })
    }
    out.push(base)
  }
  return out
}

// id + 键名 → 环境变量名（大写、非字母数字转下划线）
function envVarOfServer(id, key) {
  const idPart = String(id).replace(/[^a-zA-Z0-9]/g, '').toUpperCase()
  const keyPart = String(key).replace(/[^a-zA-Z0-9]/g, '_').toUpperCase().replace(/^_+/, '')
  return 'XWORK_MCP_' + idPart + '_' + keyPart
}

// 设置 → opencode.json 的 mcp.servers（字段白名单；空值一律省略）
// 返回 { servers, names, env }
function toOpencodeServers(list) {
  const servers = {}
  const names = []
  const env = {}
  for (const s of list || []) {
    if (!s || !s.name) continue
    const entry = { type: s.type === 'remote' ? 'remote' : 'local' }
    if (s.type === 'remote') {
      entry.url = s.url
      const headers = {}
      for (const h of s.headers || []) {
        if (!h.key) continue
        const ref = envVarOfServer(s.id, h.key)
        headers[h.key] = h.secret && h.value ? '{env:' + ref + '}' : h.value
        if (h.secret && h.value) env[ref] = h.value
      }
      if (Object.keys(headers).length) entry.headers = headers
    } else {
      entry.command = Array.isArray(s.command) ? s.command.slice() : []
      if (!entry.command.length) continue
      if (s.cwd) entry.cwd = s.cwd
      const environment = {}
      for (const e of s.env || []) {
        if (!e.key) continue
        const ref = envVarOfServer(s.id, e.key)
        environment[e.key] = e.secret && e.value ? '{env:' + ref + '}' : e.value
        if (e.secret && e.value) env[ref] = e.value
      }
      if (Object.keys(environment).length) entry.environment = environment
    }
    if (s.codemode) entry.codemode = true
    if (s.protocol && s.protocol !== 'legacy') entry.protocol = s.protocol
    if (s.timeout) entry.timeout = s.timeout
    entry.disabled = s.enabled === false
    servers[s.name] = entry
    names.push(s.name)
  }
  return { servers, names, env }
}

// 渲染层视图：密钥值一律替换为掩码
function maskServers(list) {
  return (list || []).map((s) => {
    const copy = { ...s }
    if (s.type === 'remote') {
      copy.headers = (s.headers || []).map((h) => ({
        ...h,
        value: h.secret && h.value ? SECRET_MASK : h.value
      }))
    } else {
      copy.env = (s.env || []).map((e) => ({
        ...e,
        value: e.secret && e.value ? SECRET_MASK : e.value
      }))
    }
    return copy
  })
}

// 宽松 JSONC：去掉 // 与 /* */ 注释、尾逗号（不追求完整解析器，失败即 unreadable）
function parseJsonc(text) {
  let out = ''
  let inStr = false
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (inStr) {
      out += ch
      if (ch === '\\') {
        out += next === undefined ? '' : next
        i++
      } else if (ch === quote) {
        inStr = false
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      inStr = true
      quote = ch
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    out += ch
  }
  out = out.replace(/,\s*([}\]])/g, '$1')
  return JSON.parse(out)
}

// 扫描工作区里的项目级 MCP 配置（引擎会合并，实测 2026-12-01）
// 返回 { servers: [{name, file}], unreadable: [file] }
function detectProjectServers(workspace) {
  const servers = []
  const unreadable = []
  if (!workspace || typeof workspace !== 'string') return { servers, unreadable }
  for (const rel of PROJECT_CONFIG_FILES) {
    const file = path.join(workspace, rel)
    let text
    try {
      if (!fs.existsSync(file)) continue
      text = fs.readFileSync(file, 'utf8')
    } catch {
      unreadable.push(file)
      continue
    }
    let parsed
    try {
      parsed = parseJsonc(text)
    } catch {
      unreadable.push(file)
      continue
    }
    const list = parsed && parsed.mcp && parsed.mcp.servers
    if (!list || typeof list !== 'object') continue
    for (const name of Object.keys(list)) {
      if (!servers.some((s) => s.name === name)) servers.push({ name, file })
    }
  }
  return { servers, unreadable }
}

// 是否需要重启：新增/变更了密钥（env 只在 spawn 时注入）
function secretsChanged(prevList, nextList) {
  const prev = new Map((prevList || []).map((s) => [s.name, s]))
  for (const s of nextList || []) {
    const old = prev.get(s.name)
    if (!old) {
      // 新增服务器：只要带密钥就需要重启
      const has = [...(s.env || []), ...(s.headers || [])].some((x) => x.secret && x.value)
      if (has) return true
      continue
    }
    for (const key of ['env', 'headers']) {
      const a = new Map((old[key] || []).map((x) => [x.key, x.value]))
      for (const x of s[key] || []) {
        if (!x.secret) continue
        if (a.get(x.key) !== x.value) return true
      }
    }
  }
  return false
}

module.exports = {
  SECRET_MASK,
  validateName,
  parseCommandLine,
  sanitizeServers,
  toOpencodeServers,
  maskServers,
  detectProjectServers,
  secretsChanged,
  envVarOfServer,
  genServerId,
  PROTOCOLS
}
