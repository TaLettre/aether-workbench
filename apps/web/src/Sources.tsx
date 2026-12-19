import { ResultMenu } from './ResultMenu'
import { AgGridReact } from 'ag-grid-react'
import { theme } from './DataView'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import {
  Database,
  Plus,
  RefreshCw,
  ChevronDown,
  ChevronRight,
  Table2,
  MoreHorizontal,
} from 'lucide-react'
import { request, type Dataset } from '@aether/api-client'
import {
  dialog,
  fail,
  get,
  log,
  open,
  refresh,
  run,
  set,
  useStore,
  draftChange,
  type Tab,
} from './store'
import { Button, Busy, Icon, Menu, Modal, useLoad } from './ui'
import { formats, saveFile } from './Export'
const Editor = lazy(() => import('./Editor'))
const engines = {
  mysql: 'MySQL',
  mariadb: 'MariaDB',
  postgresql: 'PostgreSQL',
  sqlite: 'SQLite',
  mssql: 'SQL Server',
  duckdb: 'DuckDB',
}
type Engine = keyof typeof engines
const ports = { mysql: 3306, mariadb: 3306, postgresql: 5432, mssql: 1433, sqlite: 0, duckdb: 0 }
const initial = {
  id: '',
  project: '',
  name: '',
  kind: 'sqlite' as Engine,
  path: '',
  host: 'localhost',
  port: 0,
  database: '',
  username: '',
  password: '',
  defaultSchema: '',
  charset: 'utf8mb4',
  tls: 'verify',
  timeout: 8,
  queryTimeout: 30,
  remember: false,
  windows: false,
  ssh: '',
  ca: '',
  cert: '',
  keyFile: '',
  timezone: '',
  poolSize: 3,
}
type Source = typeof initial & { connected?: boolean }
type Meta = {
  connection?: { encryption: string; verified?: boolean; database?: string }
  ddl?: string
  routines?: { name: string; kind: string }[]
  schemas?: string[]
  tables?: { name: string; view: boolean }[]
  columns?: { name: string; type: string; comment?: string }[]
  indexes?: string[]
  constraints?: unknown[]
  comment?: string
}
type Result = {
  object?: Dataset
  columns: string[]
  rows: Record<string, string>[]
  limited: boolean
  sql: string
  source: string
}
type Origin = { name?: string; source: string; sql: string; updated: string }
export const useSources = create<{ items: Source[]; stamp: number; words: Record<string, string[]> }>(
  () => ({ items: [], stamp: 0, words: {} }),
)
export async function loadSources() {
  const { pid } = get()
  if (!pid) return
  const items = await request<Source[]>('/sources/project/' + pid)
  if (pid === get().pid) useSources.setState({ items, stamp: Date.now(), words: {} })
}
const quote = (s: Source, k: string) => {
  const a = ['mysql', 'mariadb'].includes(s.kind) ? '\x60' : s.kind === 'mssql' ? '[' : '"',
    b = a === '[' ? ']' : a
  return a + k.replaceAll(b, b + b) + b
}
const base = (id: string) => '/sources/' + id
export function openLive(
  s: Source,
  sql = 'SELECT 1 AS result',
  name = 'SQL',
  execute = false,
  result?: Result,
  importNow = false,
) {
  open('live', undefined, undefined, s.name + ' · ' + name, {
    source: s.id,
    sql,
    execute,
    result,
    importNow,
  })
}
export function SourceDialog() {
  const { pid, modalArg, ws } = useStore()
  const [v, edit] = useState({ ...initial, ...(modalArg as Partial<Source>), project: pid })
  const [busy, start] = useState(false),
    [status, notify] = useState('')
  const [details, detail] = useState('')
  const [url, input] = useState('')
  const mysql = ['mysql', 'mariadb'].includes(v.kind)
  function parseUrl() {
    try {
      const u = new URL(url.trim().replace(/^jdbc:/i, ''))
      const kind =
        ({ postgres: 'postgresql', sqlserver: 'mssql' } as Record<string, Engine>)[
          u.protocol.slice(0, -1)
        ] ?? (u.protocol.slice(0, -1) as Engine)
      if (!Object.hasOwn(ports, kind) || !ports[kind] || !u.hostname || u.hash) throw Error()
      const options: Partial<Source> = {}
      const keys: Record<string, string> = {
        sslrootcert: 'ca',
        ssl_ca: 'ca',
        sslcert: 'cert',
        sslkey: 'keyFile',
        charset: 'charset',
        connect_timeout: 'timeout',
        querytimeout: 'queryTimeout',
        timezone: 'timezone',
        user: 'username',
        password: 'password',
        currentschema: 'defaultSchema',
      }
      for (const [key, value] of u.searchParams) {
        const k = key.toLowerCase()
        if (['sslmode', 'ssl-mode', 'tls'].includes(k)) {
          const tls = (
            {
              'verify-full': 'verify',
              verify_identity: 'verify',
              verify: 'verify',
              required: 'require',
              require: 'require',
              disable: 'disable',
              disabled: 'disable',
            } as Record<string, string>
          )[value.toLowerCase()]
          if (!tls) throw Error()
          options.tls = tls
        } else if (Object.hasOwn(keys, k))
          Object.assign(options, { [keys[k]]: keys[k].endsWith('imeout') ? Number(value) : value })
        else throw Error()
      }
      change({
        ...initial,
        id: v.id,
        project: pid,
        name: v.name,
        kind,
        host: u.hostname.replace(/^\[|\]$/g, ''),
        port: Number(u.port) || ports[kind],
        database: decodeURIComponent(u.pathname.slice(1)),
        username: decodeURIComponent(u.username),
        password: decodeURIComponent(u.password),
        ...options,
      })
      input('')
    } catch {
      notify('URL 或参数不支持，请使用 mysql://user@host:3306/db 等格式或手动配置')
    }
  }
  const local = !ports[v.kind]
  function change(p: Partial<Source>) {
    edit({ ...v, ...p })
    notify('')
    detail('')
  }
  function field(k: keyof typeof initial, title: string, type = 'text') {
    return (
      <label>
        {title}
        <input
          type={type}
          autoComplete="off"
          value={String(v[k])}
          onChange={(e) => change({ [k]: type === 'number' ? +e.target.value : e.target.value })}
        />
      </label>
    )
  }
  async function submit(save: boolean, connect = true) {
    start(true)
    notify(save && !connect ? '正在保存…' : '正在连接…')
    detail('')
    try {
      const { connected, ...entry } = v
      const body = { ...entry, password: v.password || undefined }
      if (save) {
        await request('/sources/save?connect=' + connect, body)
        await loadSources()
        dialog()
        log((connect ? '已连接 ' : '已保存 ') + v.name, false, true)
      } else {
        const res = await fetch('/api/sources/probe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (!res.ok) throw Error('配置无效，请核对名称、端口、超时和连接池范围')
        const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
        let buffer = '',
          stages: string[] = []
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += value
          const lines = buffer.split('\n')
          buffer = lines.pop()!
          for (const line of lines) {
            const r = JSON.parse(line)
            if (r.stage) {
              stages.push(r.stage)
              notify('正在' + r.stage + '…')
            } else if (r.error) {
              notify('连接失败 · ' + r.error)
              detail(JSON.stringify(r.diagnostic, null, 2))
            } else if (r.ok) {
              notify('连接成功 · 已执行 SELECT 1')
              detail(
                [
                  stages.join(' → '),
                  engines[v.kind] + ' ' + r.version + ' · ' + r.elapsed + ' ms',
                  r.user,
                  r.database || '未选默认库',
                  r.charset,
                  r.encryption,
                  !local && (r.verified ? '已要求验证证书' : '未验证证书'),
                  r.count != null && '可访问 ' + r.count + ' 个数据库',
                ]
                  .filter(Boolean)
                  .join('\n'),
              )
            }
          }
        }
      }
    } catch (e) {
      notify((e as Error).message)
    } finally {
      start(false)
    }
  }
  return (
    <Modal title={v.id ? '编辑数据库连接' : '连接数据库'}>
      <div className="form-grid">
        <label>
          数据库类型
          <select
            value={v.kind}
            onChange={(e) => {
              const kind = e.target.value as Engine
              change({ ...initial, id: v.id, project: pid, name: v.name, kind, port: ports[kind] })
            }}
          >
            {Object.entries(engines).map(([k, n]) => (
              <option value={k} key={k}>
                {n}
              </option>
            ))}
          </select>
        </label>
        {field('name', '连接名称')}
      </div>
      <details>
        <summary>从连接 URL 填写</summary>
        <div className="row">
          <input
            type="password"
            autoComplete="off"
            aria-label="连接 URL"
            value={url}
            onChange={(e) => input(e.target.value)}
          />
          <Button onClick={parseUrl}>解析 URL</Button>
        </div>
      </details>
      {local ? (
        <div className="row db-path">
          {field('path', '数据库文件绝对路径')}
          {ws.preferences && (
            <Button
              onClick={() =>
                run(async () => {
                  const path = await request<string>('/sources/pick', {})
                  if (path) change({ path })
                })
              }
            >
              选择文件
            </Button>
          )}
        </div>
      ) : (
        <>
          <div className="form-grid">
            {field('host', '主机')}
            {field('port', '端口', 'number')}
            {field(
              'database',
              mysql
                ? '默认数据库（可空，连接服务器）'
                : v.kind === 'postgresql'
                  ? '数据库（留空使用 postgres）'
                  : '数据库（留空使用账号默认库）',
            )}
            {v.kind === 'mssql' && (
              <label>
                <input
                  type="checkbox"
                  checked={v.windows}
                  onChange={(e) => change({ windows: e.target.checked })}
                />{' '}
                Windows 身份验证
              </label>
            )}
            {!v.windows && (
              <>
                {field('username', '用户名')}
                {field('password', v.id && v.remember ? '密码 · 留空沿用' : '密码', 'password')}
              </>
            )}
          </div>
          {!v.windows && (
            <label>
              <input
                type="checkbox"
                checked={v.remember}
                onChange={(e) => change({ remember: e.target.checked })}
              />{' '}
              保存到系统凭据库
            </label>
          )}
        </>
      )}
      <details>
        <summary>高级选项</summary>
        <div className="form-grid">
          {field('timeout', '连接超时（秒）', 'number')}
          {field('queryTimeout', '查询超时（秒）', 'number')}
          {!local && field('poolSize', '连接池容量（1–20）', 'number')}
          {!mysql && field('defaultSchema', '默认 Schema')}
          {!local && (
            <>
              <label>
                TLS
                <select value={v.tls} onChange={(e) => change({ tls: e.target.value })}>
                  <option value="verify">加密并验证证书</option>
                  <option value="require">加密，不验证证书</option>
                  <option value="disable">关闭（仅限可信网络）</option>
                </select>
              </label>
              {mysql && field('charset', '字符集')}
              {v.kind !== 'mssql' && field('timezone', '会话时区')}
              {v.tls !== 'disable' && v.kind !== 'mssql' && (
                <>
                  {v.tls === 'verify' && field('ca', 'CA 文件路径（PEM）')}
                  {field('cert', '客户端证书路径')}
                  {field('keyFile', '客户端私钥路径')}
                </>
              )}
              <small>
                {mysql ? 'PyMySQL' : v.kind === 'postgresql' ? 'psycopg' : 'Microsoft ODBC 17 / 18'} ·{' '}
                {v.tls === 'disable'
                  ? '有明文传输风险'
                  : v.tls === 'require'
                    ? '不校验服务器身份，可能遭中间人攻击'
                    : '验证证书链与主机名'}
              </small>
              {field('ssh', 'SSH 跳板机 · user@host')}
            </>
          )}
        </div>
      </details>
      <small>仅执行只读查询。请使用专用只读账号，快照保存在当前项目。</small>
      <div role="status">{status}</div>
      {details && (
        <details open>
          <summary>技术详情</summary>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{details}</pre>
          <Button onClick={() => run(() => navigator.clipboard.writeText(details), '已复制')}>
            复制诊断
          </Button>
        </details>
      )}
      <div className="actions">
        <Button disabled={busy || !v.name.trim()} onClick={() => submit(true, false)}>
          保存连接
        </Button>
        <Button disabled={busy || !v.name.trim()} onClick={() => submit(false)}>
          测试连接
        </Button>
        <Button variant="default" disabled={busy || !v.name.trim()} onClick={() => submit(true)}>
          保存并连接
        </Button>
      </div>
    </Modal>
  )
}
function ServerMatches({ s, search, system }: { s: Source; search: string; system: boolean }) {
  const [term, change] = useState('')
  useEffect(() => {
    const id = setTimeout(() => change(search.trim()), 450)
    return () => clearTimeout(id)
  }, [search])
  if (!term || term !== search.trim()) return null
  return (
    <ColumnMatches
      key={term + system}
      s={s}
      path={base(s.id) + '/search?' + new URLSearchParams({ q: term, system: String(system) })}
    />
  )
}
function ColumnMatches({ s, path }: { s: Source; path: string }) {
  const { data, error } = useLoad<{
    hits: { schema: string; table: string; column: string }[]
    limited: boolean
  }>(path)
  if (error) return <small className="err">{error}</small>
  if (!data) return <Busy />
  return (
    <div>
      <small>
        表与字段 · {data.hits.length}
        {data.limited ? '＋，请缩小范围' : ''}
      </small>
      {data.hits.map(({ schema, table, column }) => {
        const label = [schema, table, column].join('.')
        return (
          <button
            className="db-node"
            key={JSON.stringify([schema, table, column])}
            title={label + ' · 在 SQL 编辑器打开'}
            onClick={() =>
              openLive(
                s,
                'SELECT ' + quote(s, column) + ' FROM ' + quote(s, schema) + '.' + quote(s, table),
                table,
              )
            }
          >
            <span>{label}</span>
          </button>
        )
      })}
    </div>
  )
}
function Metadata({
  s,
  schema = '',
  table = '',
  search = '',
  system = false,
}: {
  s: Source
  schema?: string
  table?: string
  search?: string
  system?: boolean
}) {
  const { data, error } = useLoad<Meta>(
    base(s.id) + '/metadata?' + new URLSearchParams({ schema, table }),
  )
  const [expanded, toggle] = useState<string[]>(
    s.database && ['mysql', 'mariadb'].includes(s.kind)
      ? [s.database]
      : s.defaultSchema
        ? [s.defaultSchema]
        : [],
  )
  const [context, menu] = useState('')
  const matches = (v: string) => v.toLowerCase().includes(search.toLowerCase())
  const names = data?.schemas ?? data?.tables?.map((t) => t.name) ?? []
  useEffect(() => {
    if (!data) return
    const names = (
      data.schemas ??
      data.tables?.map((t) => t.name) ??
      data.columns?.map((c) => c.name) ??
      []
    ).map((k) => quote(s, k))
    useSources.setState((st) => ({
      words: { ...st.words, [s.id]: [...new Set([...(st.words[s.id] ?? []), ...names])] },
    }))
  }, [data])
  if (error) return <p className="err">{error}</p>
  if (!data) return <Busy />
  if (table)
    return (
      <div className="db-fields">
        {data.columns
          ?.filter((c) => matches(c.name) || matches(table))
          .map((c) => (
            <button
              onContextMenu={(e) => {
                e.preventDefault()
                run(() => navigator.clipboard.writeText(c.name), '已复制字段名')
              }}
              title={c.comment || '引用此字段'}
              key={c.name}
              onClick={() =>
                set({
                  right: true,
                  assistantPrompt: '@' + s.name + ' ' + schema + '.' + table + '.' + c.name + ' ',
                })
              }
            >
              {c.name}{' '}
              <small>
                {c.type} {c.comment}
              </small>
            </button>
          ))}
        <small>{data.comment}</small>
        <small>索引 {data.indexes?.join(', ') || '无'}</small>
        {Array.isArray(data.constraints?.[0]) ? (
          <>
            <small>主键 {data.constraints[0].join('、') || '无'}</small>
            {data.constraints.slice(1).map((entry, i) => {
              const fk = entry as { fields: string[]; to: string; columns: string[] }
              return (
                <small key={i}>
                  外键 {fk.fields.join('、')} → {fk.to}（{fk.columns.join('、')}）
                </small>
              )
            })}
          </>
        ) : (
          data.constraints?.map((entry, i) => <small key={i}>约束 {String(entry)}</small>)
        )}
        {data.ddl && (
          <details>
            <summary>建表语句</summary>
            <Button onClick={() => run(() => navigator.clipboard.writeText(data.ddl!), '已复制')}>
              复制
            </Button>
            <pre style={{ whiteSpace: 'pre-wrap' }}>{data.ddl}</pre>
          </details>
        )}
      </div>
    )
  return (
    <div className="db-level">
      {data.connection && (
        <small>
          {data.connection.database || '服务器'} · {data.connection.encryption}
          {data.connection.verified === true
            ? ' · 证书已验证'
            : data.connection.verified === false
              ? ' · 未验证证书'
              : ''}
        </small>
      )}
      {!schema && search.trim() && ['mysql', 'mariadb', 'postgresql'].includes(s.kind) && (
        <ServerMatches s={s} search={search} system={!!system} />
      )}
      {names
        .filter(
          (n) =>
            schema ||
            system ||
            !['mysql', 'mariadb'].includes(s.kind) ||
            !['mysql', 'sys', 'information_schema', 'performance_schema'].includes(n.toLowerCase()),
        )
        .filter((n) => matches(n) || expanded.includes(n) || matches(schema))
        .map((n) => {
          const on = expanded.includes(n),
            sql = 'SELECT * FROM ' + quote(s, schema) + '.' + quote(s, n)
          const launch = () => openLive(s, sql, n, true)
          const actions: [string, () => void][] = [
            ['打开数据表', launch],
            ['复制表名', () => run(() => navigator.clipboard.writeText(n), '已复制')],
            ['生成 SQL', () => openLive(s, sql, n)],
            ['查询行数', () => openLive(s, sql.replace('*', 'COUNT(*) AS total'), n, true)],
            ['导入到项目', () => openLive(s, sql, n, false, undefined, true)],
            [
              '交给 AI 分析',
              () => {
                launch()
                set({
                  right: true,
                  assistantPrompt:
                    '请分析 @' + s.name + ' 中的 ' + schema + '.' + n + ' 表，先检查结构和统计口径。',
                })
              },
            ],
          ]
          return (
            <div key={n}>
              <div className="tree-line">
                <button
                  className="db-node"
                  title={n}
                  onClick={() => toggle(on ? expanded.filter((x) => x !== n) : [...expanded, n])}
                >
                  {on ? <ChevronDown /> : <ChevronRight />}
                </button>
                <button
                  className="db-node grow"
                  title={n}
                  onContextMenu={(e) => {
                    if (schema) {
                      e.preventDefault()
                      menu(n === context ? '' : n)
                    }
                  }}
                  onClick={
                    schema
                      ? launch
                      : () => toggle(on ? expanded.filter((x) => x !== n) : [...expanded, n])
                  }
                >
                  {schema && <Table2 />}
                  <span>{n}</span>
                  {data.tables?.find((t) => t.name === n)?.view && <small>视图</small>}
                </button>
                {!schema && (
                  <Menu
                    trigger={
                      <Icon title="数据库操作">
                        <MoreHorizontal />
                      </Icon>
                    }
                    items={[
                      ['复制名称', () => run(() => navigator.clipboard.writeText(n), '已复制')],
                      [
                        '设为默认数据库',
                        () =>
                          run(async () => {
                            await request(base(s.id) + '/database?database=' + encodeURIComponent(n), {})
                            await loadSources()
                          }, '已切换默认数据库'),
                        !['mysql', 'mariadb'].includes(s.kind),
                      ],
                    ]}
                  />
                )}
                {schema && (
                  <Menu
                    trigger={
                      <Icon title="表操作">
                        <MoreHorizontal />
                      </Icon>
                    }
                    items={actions}
                  />
                )}
              </div>
              {context === n && (
                <div className="db-fields">
                  {actions.map(([label, act]) => (
                    <Button
                      key={label}
                      onClick={() => {
                        menu('')
                        act()
                      }}
                    >
                      {label}
                    </Button>
                  ))}
                </div>
              )}
              {on && <Metadata s={s} schema={schema || n} table={schema ? n : ''} search={search} />}
            </div>
          )
        })}
      {data.routines
        ?.filter((r) => matches(r.name))
        .map((r) => (
          <small key={r.kind + r.name}>
            {r.kind === 'PROCEDURE' ? '存储过程' : '函数'} · {r.name}
          </small>
        ))}
    </div>
  )
}
export function SourceTree() {
  const { items, stamp } = useSources()
  const [expanded, toggle] = useState<string[]>([]),
    [search, find] = useState('')
  const [system, show] = useState(false)
  const [states, mark] = useState<Record<string, string>>({})
  function manage(s: Source, action: string) {
    if (action === 'delete' && !confirm('移除连接和本机凭据？保留快照，源数据库不受影响。')) return
    run(async () => {
      mark((v) => ({ ...v, [s.id]: '连接中' }))
      try {
        await request(base(s.id) + '/manage?action=' + action, {})
        mark((v) => ({ ...v, [s.id]: '' }))
      } catch (e) {
        mark((v) => ({ ...v, [s.id]: '失败' }))
        await loadSources()
        throw e
      }
      await loadSources()
      if (action === 'connect') toggle([...expanded, s.id])
    })
  }
  return (
    <div className="db-tree">
      <div className="row">
        <b className="grow">数据源</b>
        <Icon title="刷新数据库结构" onClick={() => run(loadSources)}>
          <RefreshCw />
        </Icon>
        <Icon title="新建连接" onClick={() => dialog('source')}>
          <Plus />
        </Icon>
      </div>
      {!!items.length && (
        <input
          placeholder="搜索库、表和字段"
          maxLength={128}
          value={search}
          onChange={(e) => find(e.target.value)}
        />
      )}
      {items.some((s) => ['mysql', 'mariadb'].includes(s.kind)) && (
        <label>
          <input type="checkbox" checked={system} onChange={(e) => show(e.target.checked)} />
          显示系统库
        </label>
      )}
      {items.map((s) => (
        <div key={s.id}>
          <div className="tree-line">
            <button
              className="grow db-node"
              title={s.connected ? '已连接' : '已断开'}
              onClick={() =>
                !s.connected
                  ? manage(s, 'connect')
                  : toggle(
                      expanded.includes(s.id) ? expanded.filter((k) => k !== s.id) : [...expanded, s.id],
                    )
              }
            >
              <Database className={s.connected ? 'accent' : ''} />
              <span>{s.name}</span>
              <small>{states[s.id] || (s.connected ? s.database || engines[s.kind] : '断开')}</small>
            </button>
            <Menu
              trigger={
                <Icon title="连接管理">
                  <MoreHorizontal />
                </Icon>
              }
              items={[
                ['新建 SQL', () => openLive(s), !s.connected],
                ['编辑连接', () => dialog('source', s)],
                [
                  '复制连接',
                  () => dialog('source', { ...s, id: '', name: s.name + ' 副本', remember: false }),
                ],
                ['重新连接', () => manage(s, 'connect')],
                ['断开连接', () => manage(s, 'disconnect'), !s.connected],
                ['删除连接', () => manage(s, 'delete')],
              ]}
            />
          </div>
          {expanded.includes(s.id) && s.connected && (
            <Metadata system={system} key={stamp} s={s} search={search} />
          )}
        </div>
      ))}
    </div>
  )
}
function useJob() {
  const [job, setJob] = useState(''),
    [count, progress] = useState(0)
  useEffect(() => {
    if (!job) return
    const timer = setInterval(
      () =>
        request<{ rows: number }>('/sources/jobs/' + job)
          .then((v) => progress(v.rows || 0))
          .catch(() => {}),
      700,
    )
    return () => clearInterval(timer)
  }, [job])
  async function perform(fn: (job: string) => Promise<void>) {
    if (job) return
    const id = crypto.randomUUID()
    setJob(id)
    progress(0)
    try {
      await fn(id)
    } catch (e) {
      fail(e)
    } finally {
      setJob('')
    }
  }
  return {
    job,
    perform,
    cancel: job && (
      <Button onClick={() => run(() => request('/sources/jobs/' + job + '/cancel', {}))}>
        取消 · {count.toLocaleString()} 行
      </Button>
    ),
  }
}
export function OriginLine({ d }: { d: Dataset }) {
  const { data } = useLoad<Origin | null>('/sources/snapshot/' + d.id + '/origin')
  const { job, perform, cancel } = useJob()
  if (!data) return null
  return (
    <div className="toolbar source-line">
      <details className="grow">
        <summary>
          本地快照 · {data.name || '连接已移除'} · 上次刷新 {data.updated} UTC · v{d.version}
        </summary>
        <pre>{data.sql}</pre>
      </details>
      {cancel || (
        <Button
          disabled={!data.name || !!job}
          onClick={() => {
            if (confirm('从源数据库重新读取该查询的全部结果，保留当前版本？'))
              void perform(async (job) => {
                await request(base(data.source) + '/snapshot?did=' + d.id, { sql: data.sql, job })
                await refresh()
                log('已刷新快照', false, true)
              })
          }}
        >
          刷新快照
        </Button>
      )}
    </div>
  )
}
export function Environment() {
  const { items } = useSources()
  return (
    <select
      aria-label="SQL 执行环境"
      value=""
      onChange={(e) => {
        const s = items.find((x) => x.id === e.target.value)
        if (s) openLive(s)
      }}
    >
      <option value="">本地项目 · DuckDB</option>
      {items.map((s) => (
        <option disabled={!s.connected} key={s.id} value={s.id}>
          {s.name} · {engines[s.kind]}
        </option>
      ))}
    </select>
  )
}
export function Live({ tab }: { tab: Tab }) {
  const { items, words } = useSources()
  const { ws, pid } = useStore()
  const init = get().drafts[tab.key]?.body ?? tab.initial ?? {}
  const [sid, connect] = useState(String(init.source ?? '')),
    [code, edit] = useState(String(init.sql ?? ''))
  const [result, output] = useState<Result | undefined>(tab.initial?.result as Result | undefined)
  const [graph, plot] = useState(false)
  const [offset, page] = useState(Number(tab.initial?.offset || 0)),
    [error, err] = useState(''),
    [history, list] = useState<{ sql: string }[]>([])
  const [name, rename] = useState(tab.title.split(' · ').at(-1) ?? '快照')
  const [term, search] = useState(''),
    [field, column] = useState(''),
    [sort, order] = useState('')
  const selection = useRef(() => ''),
    { job, perform, cancel } = useJob()
  const s = items.find((x) => x.id === sid)
  const remember = (patch: Record<string, unknown>) =>
    set((st) => ({
      tabs: st.tabs.map((t) => (t.key === tab.key ? { ...t, initial: { ...t.initial, ...patch } } : t)),
    }))
  const api = base(sid)
  const load = () =>
    request<{ sql: string }[]>(api + '/history')
      .then(list)
      .catch(fail)
  useEffect(() => {
    void load()
  }, [sid])
  useEffect(() => {
    const body = { sql: code, source: sid }
    set({ editor: { kind: 'live', code, source: sid, resultId: result?.object?.id } })
    if (code !== tab.initial?.sql || sid !== tab.initial?.source)
      draftChange(tab.key, {
        name: tab.title,
        version: 0,
        body,
        tab: { ...tab, initial: { source: sid, sql: code } },
      })
  }, [code, sid, result])
  function execute(sql: string, start = 0) {
    if (!s?.connected) {
      err('连接已断开，请在数据源中重新连接')
      return
    }
    void perform(async (job) => {
      err('')
      try {
        const r = await request<Result>(api + '/query', { sql, job, offset: start })
        page(start)
        output(r)
        remember({ result: r, offset: start, execute: false })
        if (field && !r.columns.includes(field)) column('')
      } catch (e) {
        err((e as Error).message)
        throw e
      } finally {
        void load()
      }
    })
  }
  useEffect(() => {
    if (tab.initial?.execute && !result && s?.connected) execute(code)
    if (tab.initial?.importNow) {
      remember({ importNow: false })
      snapshot()
    }
  }, [])
  function snapshot() {
    if (!confirm('将当前 SQL 的全部结果分块导入本地项目？可能消耗较多时间和磁盘空间。')) return
    void perform(async (job) => {
      const d = await request<Dataset>(api + '/snapshot', { sql: code, job, name })
      await refresh()
      if (get().pid === pid) open('table', d)
    })
  }
  const dialect = s?.kind === 'mssql' ? 'transactsql' : (s?.kind ?? 'sql')
  const functions =
    s?.kind === 'mysql'
      ? ['DATE_FORMAT', 'CURDATE']
      : s?.kind === 'sqlite'
        ? ['strftime', 'date']
        : s?.kind === 'mssql'
          ? ['GETDATE', 'DATEPART']
          : ['DATE_TRUNC', 'CURRENT_DATE']
  function filter() {
    if (!s || !result) return
    const fields = field ? [field] : result.columns
    const text = ['mysql', 'mariadb'].includes(s.kind)
      ? 'CHAR'
      : s.kind === 'mssql'
        ? 'NVARCHAR(MAX)'
        : 'VARCHAR'
    const value = term.replaceAll("'", "''").replaceAll('\\', '\\\\')
    const sql =
      'SELECT * FROM (' +
      code.trim().replace(/;$/, '') +
      ') AS filtered' +
      (term
        ? ' WHERE ' +
          fields
            .map((f) => 'CAST(' + quote(s, f) + ' AS ' + text + ") LIKE '%" + value + "%'")
            .join(' OR ')
        : '') +
      (sort && field ? ' ORDER BY ' + quote(s, field) + ' ' + sort : '')
    edit(sql)
    execute(sql)
  }
  return (
    <>
      <div className="toolbar">
        <select
          aria-label="SQL 执行环境"
          value={sid}
          disabled={!!job}
          onChange={(e) => {
            const v = e.target.value
            if (v === 'local') {
              open(
                'query',
                ws.datasets.find((d) => d.project === pid && !d.temporary),
              )
              return
            }
            connect(v)
            output(undefined)
            remember({ result: undefined, execute: false, offset: 0 })
            err('')
          }}
        >
          <option value="local" disabled={!ws.datasets.some((d) => d.project === pid)}>
            本地项目 · DuckDB
          </option>
          {items.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name} · {engines[x.kind]}
            </option>
          ))}
        </select>
        <small>{s?.connected ? '实时 · 只读' : '已断开'}</small>
        <Menu
          trigger={<Button>历史</Button>}
          items={
            history.length
              ? history.map((h) => [h.sql.slice(0, 80), () => edit(h.sql)])
              : [['暂无记录', () => {}, true]]
          }
        />
        <Button
          onClick={() =>
            run(async () =>
              edit(
                (await import('sql-formatter')).format(code, {
                  language: dialect,
                  keywordCase: 'upper',
                }),
              ),
            )
          }
        >
          格式化
        </Button>
        <div className="grow" />
        {cancel || (
          <Button
            variant="default"
            disabled={!s?.connected}
            onClick={() => execute(selection.current() || code)}
          >
            运行 SQL
          </Button>
        )}
      </div>
      <Suspense fallback={<Busy />}>
        <Editor
          language="sql"
          value={code}
          onChange={edit}
          controls={{
            run: execute,
            selection,
            error,
            words: [...(words[sid] ?? []), ...functions, ...(result?.columns ?? [])],
            readonly: true,
          }}
        />
      </Suspense>
      <div className="toolbar">
        <input aria-label="快照名称" value={name} onChange={(e) => rename(e.target.value)} />
        <Button disabled={!!job || !s?.connected || !name.trim()} onClick={snapshot}>
          导入本地快照
        </Button>
        <Button
          onClick={() =>
            set({ right: true, assistantPrompt: '请分析 @' + s?.name + ' 的表结构和查询口径。' })
          }
        >
          AI 分析
        </Button>
        <Button onClick={() => saveFile(name + '.sql', () => new Blob([code]))}>保存脚本</Button>
      </div>
      {error && <pre className="err">{error}</pre>}
      {result && (
        <>
          <div className="toolbar">
            <ResultMenu object={result.object} />
            <select aria-label="筛选字段" value={field} onChange={(e) => column(e.target.value)}>
              <option value="">所有字段</option>
              {result.columns.map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
            <input placeholder="包含文本" value={term} onChange={(e) => search(e.target.value)} />
            <select disabled={!field} value={sort} onChange={(e) => order(e.target.value)}>
              <option value="">排序</option>
              <option>ASC</option>
              <option>DESC</option>
            </select>
            <Button disabled={!!job || (!term && !(sort && field))} onClick={filter}>
              应用到 SQL
            </Button>
            <Button
              disabled={!!job}
              onClick={() => {
                const sql =
                  'SELECT COUNT(*) AS total_rows FROM (' + code.trim().replace(/;$/, '') + ') AS stats'
                edit(sql)
                execute(sql)
              }}
            >
              行数
            </Button>
            <Menu
              trigger={<Button>导出完整结果</Button>}
              items={formats.map((fmt) => [
                fmt.toUpperCase(),
                () =>
                  saveFile(name + '.' + fmt, () => ({
                    table: result.object
                      ? { did: result.object.id, version: result.object.version }
                      : { source: result.source, sql: result.sql },
                  })),
              ])}
            />
          </div>
          <div className="fill grid-wrap">
            {graph ? (
              <PreviewChart result={result} />
            ) : (
              <AgGridReact
                theme={theme}
                rowData={result.rows}
                suppressFieldDotNotation
                columnDefs={result.columns.map((field) => ({
                  field,
                  minWidth: 125,
                  flex: 1,
                  sortable: false,
                }))}
              />
            )}
          </div>
          <div className="toolbar">
            <Button onClick={() => plot(!graph)}>{graph ? '返回表格' : '本页图表'}</Button>
            <small>
              {result.rows.length ? offset + 1 : 0} – {offset + result.rows.length} 行 · 每页 150 行
            </small>
            <div className="grow" />
            <Button disabled={!offset || !!job} onClick={() => execute(result.sql, offset - 150)}>
              上一页
            </Button>
            <Button
              disabled={!result.limited || !!job}
              onClick={() => execute(result.sql, offset + 150)}
            >
              下一页
            </Button>
          </div>
        </>
      )}
    </>
  )
}

function PreviewChart({ result }: { result: Result }) {
  const [x, dx] = useState(result.columns[0]),
    [y, dy] = useState(
      result.columns.find((k) => k !== x && Number.isFinite(Number(result.rows[0]?.[k]))) ?? '',
    )
  const ref = useRef<HTMLDivElement>(null)
  const dark = useStore((s) => s.dark)
  useEffect(() => {
    let live = true,
      dispose = () => {}
    if (x && y)
      void import('echarts')
        .then((ec) => {
          if (!live || !ref.current) return
          const plot = ec.init(ref.current, dark ? 'dark' : undefined)
          plot.setOption({
            backgroundColor: 'transparent',
            grid: { top: 15, bottom: 32, containLabel: true },
            tooltip: { trigger: 'axis' },
            xAxis: { type: 'category', data: result.rows.map((r) => r[x]) },
            yAxis: { type: 'value' },
            series: [{ type: 'bar', data: result.rows.map((r) => r[y] ?? null) }],
          })
          const observer = new ResizeObserver(() => plot.resize())
          observer.observe(ref.current)
          dispose = () => {
            observer.disconnect()
            plot.dispose()
          }
        })
        .catch(fail)
    return () => {
      live = false
      dispose()
    }
  }, [x, y, result, dark])
  return (
    <div className="stack fill">
      <div className="toolbar">
        <small>当前页预览 · 完整制图请导入快照</small>
        <select value={x} onChange={(e) => dx(e.target.value)}>
          {result.columns.map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
        <select value={y} onChange={(e) => dy(e.target.value)}>
          <option value="">选择数值</option>
          {result.columns.map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
      </div>
      <div className="fill" ref={ref} />
    </div>
  )
}
