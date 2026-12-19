import { useState, useEffect } from 'react'
import { create } from 'zustand'
import { CheckCircle, AlertCircle, LoaderCircle, X } from 'lucide-react'
import { request } from '@aether/api-client'
import { platform } from './platform'
import { get, log, run, useStore } from './store'
import { Button, Icon } from './ui'

const defaults = {
  ask: true,
  remember: true,
  folder: '',
  projectFolder: false,
  file: false,
  location: false,
  notice: true,
  width: 1200,
  scale: 2,
  background: 'auto',
}
export function preferences(): typeof defaults {
  return { ...defaults, ...JSON.parse(platform.get('exportPrefs', '{}')) }
}
export function ExportSettings() {
  const [v, set] = useState(preferences)
  const desktop = useStore((s) => !!s.ws.preferences)
  function change(patch: Partial<typeof defaults>) {
    const next = { ...v, ...patch }
    set(next)
    platform.set('exportPrefs', JSON.stringify(next))
  }
  const toggle = (k: keyof typeof v, label: string) => (
    <label className="row">
      <input type="checkbox" checked={!!v[k]} onChange={(e) => change({ [k]: e.target.checked })} />
      {label}
    </label>
  )
  return (
    <details className="export-options">
      <summary>文件保存与导出</summary>
      {toggle('ask', '每次询问保存位置')}
      {toggle('remember', '记住上次保存目录')}
      {desktop ? (
        <>
          {toggle('projectFolder', '优先使用当前项目的 exports 目录')}
          <input
            disabled={v.projectFolder}
            placeholder="默认目录绝对路径 · 上次目录优先"
            value={v.folder}
            onChange={(e) => change({ folder: e.target.value })}
          />
          {toggle('file', '保存后打开文件')}
          {toggle('location', '保存后定位文件')}
        </>
      ) : (
        <p>浏览器不支持另存为或关闭询问时，请在下载记录中查看。</p>
      )}
      {toggle('notice', '显示成功通知')}
      <div className="form-grid">
        <label>
          交互图宽度
          <select value={v.width} onChange={(e) => change({ width: +e.target.value })}>
            {[900, 1200, 1600, 1920].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <label>
          PNG 倍率
          <select value={v.scale} onChange={(e) => change({ scale: +e.target.value })}>
            {[1, 2, 3].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <label>
          背景
          <select value={v.background} onChange={(e) => change({ background: e.target.value })}>
            <option value="auto">跟随主题</option>
            <option value="light">白色</option>
            <option value="dark">深色</option>
          </select>
        </label>
      </div>
    </details>
  )
}

type State = {
  title?: string
  name?: string
  path?: string
  token?: string
  error?: boolean
  busy?: boolean
  detail?: string
  cancel?: () => void
}
const state = create<State>(() => ({}))
const show = (s: State) => state.setState(s, true)
function open(token: string, folder = false) {
  return run(() => request('/exports/' + token + '/open?folder=' + folder, {}))
}
export function ExportNotice() {
  const s = state()
  const [hover, set] = useState(false)
  useEffect(() => {
    if (!s.title) {
      set(false)
      return
    }
    if (s.busy || hover) return
    const id = setTimeout(() => show({}), s.error ? 18000 : 9500)
    return () => clearTimeout(id)
  }, [s, hover])
  if (!s.title) return null
  return (
    <aside
      className="export-notice"
      role="status"
      onMouseEnter={() => set(true)}
      onMouseLeave={() => set(false)}
    >
      <div className="row">
        {s.busy ? (
          <LoaderCircle className="spin" />
        ) : s.error ? (
          <AlertCircle className="err" />
        ) : (
          <CheckCircle />
        )}
        <strong className="grow">{s.title}</strong>
        {s.busy ? (
          s.cancel && <Button onClick={s.cancel}>取消导出</Button>
        ) : (
          <Icon title="关闭通知" onClick={() => show({})}>
            <X />
          </Icon>
        )}
      </div>
      <b>{s.name}</b>
      {s.busy && <progress />}
      <small>{s.path || s.detail}</small>
      {s.path && (
        <div className="row">
          <Button onClick={() => open(s.token!)}>打开文件</Button>
          <Button onClick={() => open(s.token!, true)}>打开所在文件夹</Button>
          <Button onClick={() => run(() => navigator.clipboard.writeText(s.path!), '已复制路径')}>
            复制路径
          </Button>
        </div>
      )}
    </aside>
  )
}
type Content = Blob | { table: object } | { report: object }
type Saved = { name: string; path: string; size: number }
export const formats = ['csv', 'xlsx', 'json', 'parquet']
export async function saveFile(filename: string, make: () => Promise<Content> | Content) {
  if (state.getState().busy) return
  const desktop = !!get().ws.preferences
  const prefs = preferences()
  const ext = filename.split('.').pop()!
  let name =
    (filename
      .slice(0, -ext.length - 1)
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .trim()
      .slice(0, 135) || '分析结果') +
    '.' +
    ext
  const project = get().pid
  const abort = new AbortController()
  let token = '',
    timer = 0,
    handle: any
  show({ title: '请选择保存位置', name, busy: true })
  try {
    const picker = (window as any).showSaveFilePicker
    if (!desktop && prefs.ask && picker) {
      try {
        handle = await picker.call(window, {
          suggestedName: name,
          ...(prefs.remember ? { id: 'aether-export' } : {}),
          excludeAcceptAllOption: true,
          types: [
            { description: ext.toUpperCase(), accept: { 'application/octet-stream': ['.' + ext] } },
          ],
        })
      } catch (e) {
        if (!(e instanceof DOMException && ['SecurityError', 'NotSupportedError'].includes(e.name)))
          throw e
      }
      if (handle && !handle.name.toLowerCase().endsWith('.' + ext))
        throw Error('请使用 .' + ext + ' 扩展名')
      if (handle) name = handle.name
    }
    const chosen = await request<{ token: string; name: string } | null>('/exports/choose', {
      project,
      name,
      ask: prefs.ask,
      remember: prefs.remember,
      folder: prefs.folder,
      projectFolder: prefs.projectFolder,
    })
    if (!chosen) throw new DOMException('已取消', 'AbortError')
    token = chosen.token
    name = chosen.name
    const base = '/exports/' + token
    show({
      title: '正在导出',
      name,
      busy: true,
      cancel: () => {
        abort.abort()
        void request(base + '/cancel', {}).catch(() => {})
      },
    })
    state.setState({ token })
    timer = window.setInterval(async () => {
      const p = await request<{ rows: number; bytes: number }>(base + '/status').catch(() => null)
      if (p && state.getState().token === token && state.getState().busy && (p.rows || p.bytes))
        state.setState({
          detail: p.rows ? p.rows.toLocaleString() + ' 行' : (p.bytes / 1048576).toFixed(2) + ' MB',
        })
    }, 650)
    const content = await make()
    abort.signal.throwIfAborted()
    let saved: Saved
    if (content instanceof Blob) {
      if (!content.size) throw Error('文件内容为空')
      const form = new FormData()
      form.append('file', content, 'export')
      saved = await request<Saved>(base + '/blob', form)
    } else
      saved = await ('report' in content
        ? request<Saved>(base + '/report', content.report)
        : request<Saved>(base + '/table', content.table))
    if (!desktop) {
      abort.signal.throwIfAborted()
      const url = '/api' + base + '/file'
      if (!handle) {
        const a = document.createElement('a')
        a.download = name
        a.href = url
        document.body.append(a)
        a.click()
        a.remove()
        show({ title: '已提交浏览器下载', name, detail: '按 Ctrl + J 查看下载进度和位置' })
        return
      }
      const response = await fetch(url, { signal: abort.signal })
      if (!response.ok || !response.body) throw Error('导出文件读取失败')
      await response.body.pipeTo(await handle.createWritable(), { signal: abort.signal })
      if ((await handle.getFile()).size !== saved.size) throw Error('写入后文件大小校验失败')
    }
    log('导出成功 · ' + (saved.path || name))
    show(
      prefs.notice
        ? { title: '导出成功', name, path: saved.path, token, detail: '文件已写入所选位置' }
        : {},
    )
    if (desktop && prefs.file) void open(token)
    if (desktop && prefs.location) void open(token, true)
  } catch (e) {
    const cancelled = abort.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')
    if (token) void request('/exports/' + token + '/cancel', {}).catch(() => {})
    const title = cancelled ? '已取消导出' : '导出失败',
      detail = cancelled ? '' : (e as Error).message
    show({ title, name, error: !cancelled, detail })
    log(title + ' · ' + name + ' ' + detail)
  } finally {
    clearInterval(timer)
  }
}
