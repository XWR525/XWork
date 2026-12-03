import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Boxes, ChevronDown, Plug, Plus, RefreshCw, ShieldAlert, Trash2, Wifi } from 'lucide-react'

const api = window.xwork

const STATUS_TEXT = {
  connected: '已连接',
  pending: '连接中…',
  disabled: '已停用',
  failed: '连接失败',
  needs_auth: '需要登录'
}

const emptyDraft = () => ({
  id: '',
  name: '',
  type: 'local',
  description: '',
  enabled: false, // 新建默认不启用：保存后在 MCP 列表里开启
  command: '',
  cwd: '',
  env: [],
  url: '',
  headers: [],
  codemode: false,
  protocol: 'legacy',
  timeout: null
})

function quoteArg(v) {
  return /[\s"]/.test(v) ? '"' + v.replace(/"/g, '\\"') + '"' : v
}

function serverToDraft(s) {
  return {
    id: s.id || '',
    name: s.name || '',
    type: s.type === 'remote' ? 'remote' : 'local',
    description: s.description || '',
    enabled: s.enabled !== false,
    command: Array.isArray(s.command) ? s.command.map(quoteArg).join(' ') : '',
    cwd: s.cwd || '',
    env: (s.env || []).map((e) => ({ ...e })),
    url: s.url || '',
    headers: (s.headers || []).map((h) => ({ ...h })),
    codemode: s.codemode === true,
    protocol: s.protocol || 'legacy',
    timeout: s.timeout || null
  }
}

// 类型下拉：与对话区模型选择同款弹层（panel2 底、圆角 10、选项 hover 强调色），箭头不贴边
function TypeSelect({ value, onChange }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)
  useEffect(() => {
    if (!open) return
    const close = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false)
    }
    window.addEventListener('mousedown', close)
    return () => window.removeEventListener('mousedown', close)
  }, [open])
  const opts = [
    { value: 'local', label: '本地（启动命令）' },
    { value: 'remote', label: '远程（HTTP 地址）' }
  ]
  const cur = opts.find((o) => o.value === value) || opts[0]
  return (
    <div className="mcp-select" ref={ref}>
      <button type="button" className="mcp-select-btn" onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open}>
        <span className="mcp-select-label">{cur.label}</span>
        <ChevronDown size={14} strokeWidth={2} className="mcp-select-arrow" aria-hidden="true" />
      </button>
      {open ? (
        <div className="mcp-select-pop" role="listbox">
          {opts.map((o) => (
            <button
              key={o.value}
              type="button"
              role="option"
              aria-selected={o.value === value}
              className={`mcp-select-opt${o.value === value ? ' active' : ''}`}
              onClick={() => {
                onChange(o.value)
                setOpen(false)
              }}
            >
              {o.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function KvEditor({ rows, onChange, keyPlaceholder, valuePlaceholder }) {
  const list = Array.isArray(rows) ? rows : []
  const update = (i, patch) => onChange(list.map((r, idx) => (idx === i ? { ...r, ...patch } : r)))
  return (
    <div className="mcp-kv">
      {list.map((row, i) => (
        <div className="mcp-kv-row" key={i}>
          <input
            className="set-input"
            value={row.key}
            placeholder={keyPlaceholder}
            onChange={(e) => update(i, { key: e.target.value })}
          />
          <input
            className="set-input"
            value={row.value}
            placeholder={valuePlaceholder}
            onChange={(e) => update(i, { value: e.target.value })}
          />
          <label className="tc-inline mcp-kv-secret" title="标记为密钥：加密存储，配置里只写 {env:...}">
            <input
              type="checkbox"
              checked={row.secret === true}
              onChange={(e) => update(i, { secret: e.target.checked })}
            />
            密钥
          </label>
          <button
            className="mcp-kv-del"
            type="button"
            title="删除这一项"
            onClick={() => onChange(list.filter((_, idx) => idx !== i))}
          >
            <Trash2 size={14} />
          </button>
        </div>
      ))}
      <button className="mcp-link-btn" type="button" onClick={() => onChange(list.concat([{ key: '', value: '', secret: false }]))}>
        + 添加一项
      </button>
    </div>
  )
}

function StatIcon({ kind }) {
  const props = { size: 13, strokeWidth: 1.8, 'aria-hidden': true }
  if (kind === 'connected') return <Wifi {...props} />
  if (kind === 'project') return <ShieldAlert {...props} />
  if (kind === 'error') return <AlertTriangle {...props} />
  return <Plug {...props} />
}

export default function McpPage({ workspace, onNotice, setConfirm }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [drawer, setDrawer] = useState(null) // { draft, error, saving }
  const [expanded, setExpanded] = useState({})

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setData(await api.mcpList())
    } catch (e) {
      setError(e.message || String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load, workspace])

  // 有 pending / 正在应用时轮询刷新（不用等用户点刷新）
  useEffect(() => {
    const rows = data?.servers || []
    const busy = rows.some((s) => !s.status || s.status?.status === 'pending')
    if (!busy) return undefined
    const timer = setInterval(load, 2000)
    return () => clearInterval(timer)
  }, [data, load])

  const servers = data?.servers || []
  const managed = useMemo(() => servers.filter((s) => s.managed), [servers])
  const project = useMemo(() => servers.filter((s) => !s.managed && s.project), [servers])
  const external = useMemo(() => servers.filter((s) => !s.managed && !s.project), [servers])
  const resourcesByServer = useMemo(() => {
    const map = {}
    for (const r of data?.resources?.resources || []) map[r.server] = (map[r.server] || 0) + 1
    return map
  }, [data])

  const engineRunning = data?.engine?.running === true
  const total = servers.length
  const enabledCount = managed.filter((s) => s.enabled !== false).length
  const connectedCount = servers.filter((s) => s.status?.status === 'connected').length
  const errorCount = servers.filter((s) => ['failed', 'needs_auth'].includes(s.status?.status)).length

  const openNew = () => setDrawer({ draft: emptyDraft(), error: '', saving: false })
  const openEdit = (s) => setDrawer({ draft: serverToDraft(s), error: '', saving: false })
  const patchDraft = (patch) => setDrawer((d) => (d ? { ...d, draft: { ...d.draft, ...patch } } : d))

  const performSave = async (payload, ackPermissions = false) => {
    setDrawer((d) => (d ? { ...d, saving: true, error: '' } : d))
    try {
      const r = await api.mcpSave({ ...payload, ...(ackPermissions ? { ackPermissions: true } : {}) })
      if (r?.needsPermissionAck) {
        setDrawer((d) => (d ? { ...d, saving: false } : d))
        setConfirm?.({
          title: '应用 MCP 配置',
          message: `应用配置会取消 ${r.pending} 个其它会话中等待的权限确认，是否继续？`,
          confirmLabel: '继续',
          onConfirm: () => performSave(payload, true)
        })
        return
      }
      if (!r?.ok) {
          setDrawer((d) => (d ? { ...d, saving: false, error: r?.error || '保存失败' } : d))
        return
      }
      setDrawer(null)
      if (r.ready && r.ready.ok === false && r.ready.pending?.length) {
        onNotice?.(`已保存，但 ${r.ready.pending.join('、')} 仍在连接中`)
      } else {
        onNotice?.(payload.id ? 'MCP 服务器已更新' : 'MCP 服务器已添加')
      }
      await load()
    } catch (e) {
      setDrawer((d) => (d ? { ...d, saving: false, error: e.message || String(e) } : d))
    }
  }

  const save = () => {
    if (!drawer) return
    const draft = drawer.draft
    if (!draft.name.trim()) return setDrawer({ ...drawer, error: '请填写名称' })
    const payload = {
      ...draft,
      name: draft.name.trim(),
      command: draft.type === 'local' ? draft.command : undefined,
      url: draft.type === 'remote' ? draft.url.trim() : undefined
    }
    performSave(payload)
  }

  const remove = (s) => {
    setConfirm?.({
      title: '删除 MCP 服务器',
      message: `确定删除「${s.name}」？配置与密钥会一并删除。`,
      danger: true,
      confirmLabel: '删除',
      onConfirm: async () => {
        const r = await api.mcpDelete(s.id)
        if (!r?.ok) return onNotice?.(r?.error || '删除失败')
        onNotice?.(`已删除 ${s.name}`)
        await load()
      }
    })
  }

  const toggle = async (s, enabled) => {
    const r = await api.mcpToggle(s.id, enabled)
    if (!r?.ok) return onNotice?.(r?.error || '操作失败')
    await load()
  }

  const setConsent = async (granted) => {
    const r = await api.mcpConsent(data.workspace, granted)
    if (!r?.ok) return onNotice?.(r?.error || '操作失败')
    onNotice?.(granted ? '已允许本项目运行 MCP' : '已撤销本项目的 MCP 运行授权')
    await load()
  }

  const renderStatus = (s) => {
    const st = s.status?.status || (!s.status && engineRunning ? 'pending' : null)
    if (!st) return <span className="mcp-status unknown"><i className="mcp-dot" />未启动</span>
    return (
      <span className={`mcp-status ${st}`} title={s.status?.error || ''}>
        <i className="mcp-dot" />
        {STATUS_TEXT[st] || st}
      </span>
    )
  }

  const renderCard = (s) => (
    <div className={`task-card mcp-card${s.status?.status === 'failed' ? ' mcp-card-bad' : ''}`} key={s.id || s.name}>
      <div className="task-card-head">
        <div className="task-card-icon" aria-hidden="true">
          <Plug size={17} strokeWidth={1.7} />
        </div>
        <span className="task-card-name" title={s.name}>
          {s.name}
        </span>
        <span className="mcp-tag">{s.type === 'remote' ? '远程' : '本地'}</span>
        {s.codemode ? <span className="mcp-tag">codemode</span> : null}
        {renderStatus(s)}
        <div className="tb-spacer" />
        <label className="task-toggle" title={s.enabled === false ? '点击启用' : '点击停用'}>
          <input type="checkbox" checked={s.enabled !== false} onChange={(e) => toggle(s, e.target.checked)} />
          <span className="task-toggle-track" />
        </label>
      </div>
      <div className="task-card-meta mcp-card-meta">
        <span title={s.type === 'remote' ? s.url : (s.command || []).join(' ')}>
          {s.type === 'remote' ? s.url : (s.command || []).join(' ')}
        </span>
        <span className="task-next muted">
          {resourcesByServer[s.name] ? `资源 ${resourcesByServer[s.name]}` : '无资源'}
        </span>
      </div>
      {s.status?.error ? <div className="mcp-card-error">{s.status.error}</div> : null}
      <div className="task-card-ops">
        <button onClick={() => openEdit(s)}>编辑</button>
        <button onClick={() => remove(s)}>删除</button>
      </div>
    </div>
  )

  return (
    <div className="tasks-page">
      <div className="tasks-head">
        <div className="tasks-title">
          <div className="page-eyebrow">能力扩展</div>
          <span className="tasks-title-main">MCP</span>
          <span className="tasks-title-sub">连接外部 MCP 服务器：本地命令或远程地址，为 AI 扩展工具能力</span>
          <span className="tasks-title-sub">保存后引擎会重新加载配置，约 2–4 秒内完成重连</span>
        </div>
        <div className="page-actions">
          <button className="page-btn" onClick={load} disabled={loading}>
            <RefreshCw size={14} strokeWidth={2} aria-hidden="true" /> 刷新
          </button>
          <button className="page-btn primary" onClick={openNew}>
            <Plus size={14} strokeWidth={2} aria-hidden="true" /> 添加服务器
          </button>
        </div>
      </div>

      <div className="tasks-body">
        <div className="tasks-stats">
          <div className="task-stat">
            <div className="task-stat-label"><StatIcon kind="enabled" />服务器</div>
            <div className="task-stat-value">{enabledCount}<small> / {managed.length}</small></div>
            <div className="task-stat-note">共 {managed.length} 个已配置，{managed.length - enabledCount} 个已停用</div>
          </div>
          <div className="task-stat">
            <div className="task-stat-label"><StatIcon kind="connected" />已连接</div>
            <div className="task-stat-value">{connectedCount}<small> / {total}</small></div>
            <div className="task-stat-note">{engineRunning ? '引擎运行中，状态实时刷新' : '引擎未启动'}</div>
          </div>
          <div className="task-stat">
            <div className="task-stat-label"><StatIcon kind="project" />项目级</div>
            <div className="task-stat-value">{project.length}</div>
            <div className="task-stat-note">
              {project.length === 0 ? '工作区未自带 MCP 配置' : data?.consent ? '已授权运行' : '未授权 · 运行任务前确认'}
            </div>
          </div>
          <div className="task-stat">
            <div className="task-stat-label"><StatIcon kind="error" />异常</div>
            <div className="task-stat-value">{errorCount}</div>
            <div className="task-stat-note">{errorCount ? '连接失败或需要登录，见卡片详情' : '暂无异常'}</div>
          </div>
        </div>

        {error ? <div className="mcp-banner bad">{error}</div> : null}
        {!engineRunning ? (
          <div className="mcp-banner">引擎未启动，无法获取连接状态。配置仍会保存，启动引擎后生效。</div>
        ) : null}
        {(data?.projectUnreadable || []).length ? (
          <div className="mcp-banner">有项目级配置文件无法解析：{data.projectUnreadable.join('、')}</div>
        ) : null}

        {loading && !data ? (
          <div className="tasks-loading">加载中…</div>
        ) : servers.length === 0 ? (
          <div className="tasks-empty">
            <div className="tasks-empty-icon"><Plug size={40} strokeWidth={1.5} aria-hidden="true" /></div>
            <div className="tasks-empty-title">还没有配置 MCP 服务器</div>
            <div className="tasks-empty-sub">
              MCP 能让 AI 用上外部工具：文件系统、数据库、内部服务……添加后可在对话中直接调用
            </div>
          </div>
        ) : (
          <div className="tasks-list mcp-list">
            {managed.map(renderCard)}

            {project.length ? (
              <div className="mcp-project">
                <div className="mcp-project-head">
                  <ShieldAlert size={16} />
                  <div>
                    <strong>项目级 MCP</strong>
                    <p>
                      该工作区自带 {project.length} 个 MCP 服务器，运行任务时会加载。
                      {data.consent ? '已允许本项目运行。' : '未授权时，手动运行会先确认，定时任务会跳过。'}
                    </p>
                  </div>
                  <button className="page-btn" onClick={() => setConsent(!data.consent)}>
                    {data.consent ? '撤销允许' : '允许本项目运行 MCP'}
                  </button>
                </div>
                {project.map((s) => (
                  <div className="task-card mcp-card readonly" key={'proj-' + s.name}>
                    <div className="task-card-head">
                      <div className="task-card-icon" aria-hidden="true">
                        <Boxes size={17} strokeWidth={1.7} />
                      </div>
                      <span className="task-card-name">{s.name}</span>
                      <span className="mcp-tag">项目级 · 只读</span>
                      {renderStatus(s)}
                    </div>
                    <div className="task-card-meta mcp-card-meta">
                      <span>{s.file || '来自项目 .opencode 配置'}</span>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}

            {external.length ? (
              <div className="mcp-section">
                <div className="mcp-section-title">外部服务器（手工写入配置，只读）</div>
                {external.map((s) => (
                  <div className="task-card mcp-card readonly" key={'ext-' + s.name}>
                    <div className="task-card-head">
                      <div className="task-card-icon" aria-hidden="true">
                        <Plug size={17} strokeWidth={1.7} />
                      </div>
                      <span className="task-card-name">{s.name}</span>
                      <span className="mcp-tag">外部</span>
                      {renderStatus(s)}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        )}
      </div>

      {drawer ? (
        <div className="perm-mask">
          <div className="perm-card task-create-card" onClick={(e) => e.stopPropagation()}>
            <div className="perm-title">{drawer.draft.id ? '编辑 MCP 服务器' : '添加 MCP 服务器'}</div>
            <div className="tc-body">
              <div className="tc-group">
                <div className="tc-label">名称</div>
                <input
                  className="set-input"
                  placeholder="例如：filesystem（会成为工具名前缀）"
                  value={drawer.draft.name}
                  onChange={(e) => patchDraft({ name: e.target.value })}
                />
              </div>

              <div className="tc-group">
                <div className="tc-label">类型</div>
                <TypeSelect value={drawer.draft.type} onChange={(v) => patchDraft({ type: v })} />
              </div>

              {drawer.draft.type === 'local' ? (
                <>
                  <div className="tc-group">
                    <div className="tc-label">启动命令</div>
                    <input
                      className="set-input"
                      placeholder='npx -y @modelcontextprotocol/server-filesystem "D:\work"'
                      value={drawer.draft.command}
                      onChange={(e) => patchDraft({ command: e.target.value })}
                    />
                    <div className="mcp-hint">这是在本机执行的命令，以当前用户权限运行。</div>
                  </div>
                  <div className="tc-group">
                    <div className="tc-label">工作目录（可选）</div>
                    <input
                      className="set-input"
                      placeholder="留空 = 引擎工作目录"
                      value={drawer.draft.cwd}
                      onChange={(e) => patchDraft({ cwd: e.target.value })}
                    />
                  </div>
                  <div className="tc-group">
                    <div className="tc-label">环境变量（可选）</div>
                    <KvEditor
                      rows={drawer.draft.env}
                      onChange={(env) => patchDraft({ env })}
                      keyPlaceholder="KEY"
                      valuePlaceholder="值（可标记为密钥）"
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="tc-group">
                    <div className="tc-label">地址</div>
                    <input
                      className="set-input"
                      placeholder="https://mcp.example.com/mcp"
                      value={drawer.draft.url}
                      onChange={(e) => patchDraft({ url: e.target.value })}
                    />
                  </div>
                  <div className="tc-group">
                    <div className="tc-label">请求头（可选）</div>
                    <KvEditor
                      rows={drawer.draft.headers}
                      onChange={(headers) => patchDraft({ headers })}
                      keyPlaceholder="Authorization"
                      valuePlaceholder="Bearer …（可标记为密钥）"
                    />
                  </div>
                  <div className="mcp-hint">需要 OAuth 登录的服务器暂不支持在 XWork 内授权，会显示「需要登录」。</div>
                </>
              )}

              <div className="mcp-toggle-row">
                <div className="mcp-toggle-main">
                  <div className="mcp-toggle-title">通过 Code Mode 暴露工具</div>
                  <div className="mcp-hint">默认关闭：关闭时工具直接可用；开启后需通过 execute 调用</div>
                </div>
                <label className="task-toggle" title={drawer.draft.codemode === true ? '点击关闭' : '点击开启'}>
                  <input
                    type="checkbox"
                    checked={drawer.draft.codemode === true}
                    onChange={(e) => patchDraft({ codemode: e.target.checked })}
                  />
                  <span className="task-toggle-track" />
                </label>
              </div>
              <div className="mcp-hint">
                {drawer.draft.id ? '启停请回到 MCP 列表操作。' : '新服务器默认不启用，保存后可在 MCP 列表里启动。'}
              </div>

              {drawer.error ? <div className="mcp-banner bad">{drawer.error}</div> : null}
            </div>
            <div className="perm-btns">
              <button onClick={() => setDrawer(null)} disabled={drawer.saving}>
                取消
              </button>
              <button className="primary" onClick={save} disabled={drawer.saving}>
                {drawer.saving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
