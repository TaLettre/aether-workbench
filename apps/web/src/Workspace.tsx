import { platform } from './platform'
import { useState } from 'react'
import {
  Folder,
  FolderOpen,
  Trash2,
  HardDrive,
  ArrowUp,
  RotateCcw,
  FilePlus2,
  BookOpen,
} from 'lucide-react'
import { request, type Upload } from '@aether/api-client'
import {
  useStore,
  dialog,
  run,
  log,
  refresh,
  switchProject,
  get,
  reveal,
  reloadTab,
  restoreDraft,
  draftChange,
  flushDrafts,
  closeTab,
} from './store'
import { Button, Modal, useLoad } from './ui'

type Item = { id: string; name: string; kind: string; state?: string }
type Storage = {
  items: Item[]
  bytes: number
  cache: number
  backups: string
  references: { id: string; name: string; original: string }[]
}
type Location = { path: string; parent: string; entries: string[] }
const mb = (bytes = 0) => (bytes / 1048576).toFixed(2) + ' MB'

function Directory({ path, update }: { path: string; update: (p: string) => void }) {
  const [browser, browse] = useState<Location>()
  const go = (value: string) =>
    run(async () => {
      browse(await request<Location>('/browse', { path: value }))
    })
  return (
    <>
      <div className="row">
        <input
          aria-label="本地目录"
          placeholder="输入本地绝对路径"
          value={path}
          onChange={(e) => update(e.target.value)}
        />
        <Button
          onClick={() =>
            get().ws.preferences
              ? run(async () => {
                  const selected = await request<string>('/pick-directory', { path })
                  if (selected) update(selected)
                })
              : go('')
          }
        >
          <FolderOpen />
          浏览
        </Button>
      </div>
      {browser && (
        <div className="directory">
          <div className="row">
            <Button disabled={!browser.path} onClick={() => go(browser.parent)}>
              <ArrowUp />
              上级
            </Button>
            <small className="grow">{browser.path || '本机磁盘'}</small>
            <Button
              disabled={!browser.path}
              onClick={() => {
                update(browser.path)
                browse(undefined)
              }}
            >
              选择此目录
            </Button>
          </div>
          <div className="directory-list">
            {browser.entries.map((v) => (
              <Button variant="ghost" key={v} onClick={() => go(v)}>
                <Folder />
                {v.slice(browser.path.length).replace(/^[\\/]/, '')}
              </Button>
            ))}
          </div>
        </div>
      )}
    </>
  )
}
export function removeItems(ids: string[], purge = false) {
  const { ws, pid } = get()
  const count = ws.resources.filter((r) => ids.includes(r.dataset) && !ids.includes(r.id)).length
  const impact = count ? '，关联的 ' + count + ' 项查询、图表等将一并' + (purge ? '删除' : '隐藏') : ''
  if (
    (purge || ids.length > 1 || count) &&
    !window.confirm(
      (purge ? '永久删除' : '移入回收站') +
        ' ' +
        ids.length +
        ' 项' +
        impact +
        '？外部文件与源数据库不受影响。' +
        (purge ? '此操作无法撤销。' : ''),
    )
  )
    return
  return run(async () => {
    await flushDrafts()
    const path = '/projects/' + pid + '/batch'
    await request(path, { ids, action: purge ? 'purge' : 'trash', confirmed: purge })
    await refresh()
    log((purge ? '已永久删除 ' : '已移入回收站 ') + ids.length + ' 项', false, true)
    if (!purge) useStore.setState({ undoTrash: { pid, ids } })
  })
}
export function ProjectDialog() {
  const { ws, pid, dialog: modal, modalArg, busy } = useStore()
  const project = ws.projects.find((p) => p.id === pid)!
  const [name, edit] = useState((modalArg as Item)?.name ?? '')
  const prefs = projectPrefs()
  const [path, choose] = useState(
    ['project', 'open'].includes(modal)
      ? (prefs.remember && platform.get('lastParent')) || prefs.directory
      : '',
  )
  const [memory, remember] = useState(project?.memory ?? '')
  const [mode, select] = useState(modal)
  const [target, focus] = useState<Item | undefined>(modalArg as Item | undefined)
  const { data } = useLoad<Storage>('/projects/' + pid + '/storage')
  const confirm = target?.name ?? project?.name
  const [selected, pick] = useState<string[]>([])
  const [option, action] = useState((modalArg as any)?.rename ? 'rename' : '')
  const [response, notify] = useState('')
  const operating = async (endpoint: string, body: Record<string, unknown>) => {
    await flushDrafts()
    const r = await request<{ id?: string; path?: string; open?: boolean }>(endpoint, body)
    if (r.path && ['copy', 'saveAs'].includes(mode)) {
      const copy = await request<{ id: string }>('/projects/open', { path: r.path })
      if (r.open) r.id = copy.id
    }
    if (mode === 'project' && prefs.remember) platform.set('lastParent', path)
    await refresh()
    if (r.id) switchProject(r.id)
    if (target)
      for (const tab of get().tabs)
        if ((tab.rid ?? tab.did) === target.id) reloadTab(tab.key, name || undefined)
    if (mode === 'backup') {
      notify('备份完成 · ' + r.path)
      return
    }
    dialog()
    log(
      (mode === 'project' ? '已创建项目' : mode === 'open' ? '已打开项目' : '操作已保存') +
        (r.path ? ' · ' + r.path : ''),
      false,
      true,
    )
  }
  const submit = () =>
    run(async () => {
      if (mode === 'reference') {
        dialog('import', await request<Upload>('/reference', { path }))
        return
      }
      if (mode === 'project' || mode === 'open')
        return operating(
          mode === 'project' ? '/projects' : '/projects/open',
          mode === 'project' ? { name, path } : { path },
        )
      const op = option || mode
      if (target && target.kind !== 'project')
        return operating('/items/' + target.id, { action: op, value: op === 'purge' ? confirm : name })
      return operating('/projects/' + (target?.id ?? pid), {
        action: op,
        path,
        value: op === 'memory' ? memory : ['purge', 'prune'].includes(op) ? confirm : name,
      })
    })
  function manage(item: Item, op = '') {
    focus(item)
    select('item')
    action(op)
    edit(item.name)
  }
  const heading: Record<string, string> = {
    project: '新建项目',
    open: '打开已有项目',
    storage: '项目与存储',
    reference: '引用本地文件',
    memory: '项目记忆与业务规则',
    backup: '备份项目',
    copy: '复制项目',
    saveAs: '项目另存为',
    folder: '重命名实际项目文件夹',
    migrate: '迁移项目',
    rename: '重命名项目',
    item: '管理资源',
    prune: '清理历史版本',
  }
  const critical = ['purge', 'prune'].includes(option || mode)
  const ok =
    mode === 'project'
      ? '创建项目'
      : mode === 'open'
        ? '打开项目'
        : mode === 'reference'
          ? '读取文件'
          : option === 'trash'
            ? '确认移入回收站'
            : option === 'remove'
              ? '确认移除'
              : critical
                ? '永久清理'
                : mode === 'memory'
                  ? '保存规则'
                  : '确认'
  return (
    <Modal title={heading[mode] ?? '项目管理'}>
      {mode === 'storage' ? (
        <>
          <section className="storage-overview">
            <b>{project.name}</b>
            <p>{project.path}</p>
            <div className="row">
              <HardDrive />
              {mb(data?.bytes)} 原件与快照
              <div className="grow" />
              <Button onClick={reveal}>
                <FolderOpen />
                打开文件夹
              </Button>
            </div>
          </section>
          <div className="row wrap">
            {[
              ['rename', '重命名'],
              ['folder', '重命名文件夹'],
              ['saveAs', '另存为'],
              ['copy', '复制项目'],
              ['backup', '备份'],
              ['migrate', '迁移'],
              ['memory', '业务规则'],
              ['prune', '清理历史'],
            ].map(([k, v]) => (
              <Button
                key={k}
                onClick={() => {
                  select(k)
                  edit(k === 'rename' ? project.name : '')
                }}
              >
                {v}
              </Button>
            ))}
            <Button variant="danger" onClick={() => manage({ ...project, kind: 'project' }, 'trash')}>
              删除项目
            </Button>
          </div>
          <Button onClick={() => run(() => operating('/projects/' + pid, { action: 'cache' }))}>
            清理超过 24 小时的临时文件 · {mb(data?.cache)}
          </Button>
          {data?.references.map((r, i) => (
            <p key={i}>
              外部引用 · {r.name}
              <br />
              {r.original}
              <Button
                onClick={() => {
                  const path = prompt('选择同格式文件，仅重新定位来源，不改变现有快照', r.original)
                  if (path)
                    run(() => operating('/projects/' + pid, { action: 'relink', path, value: r.id }))
                }}
              >
                重新定位
              </Button>
            </p>
          ))}
          {prefs.backup && <small>自动备份 · {data?.backups}</small>}
          <b>已移除与回收站</b>
          {!!data?.items.length && (
            <div className="row">
              <Button
                onClick={() =>
                  run(() =>
                    operating('/projects/' + pid + '/batch', {
                      action: 'restore',
                      ids: selected.length ? selected : data.items.map((r) => r.id),
                    }),
                  )
                }
              >
                {selected.length ? '恢复所选 ' + selected.length : '全部恢复'}
              </Button>
              <Button
                variant="danger"
                disabled={!data.items.some((r) => r.state === 'trash')}
                onClick={() => {
                  const ids = data.items.filter((r) => r.state === 'trash').map((r) => r.id)
                  if (
                    window.confirm(
                      '永久删除回收站中的 ' + ids.length + ' 项及关联资源？外部原件和数据库不受影响。',
                    )
                  )
                    void run(() =>
                      operating('/projects/' + pid + '/batch', {
                        ids,
                        action: 'purge',
                        confirmed: true,
                      }),
                    )
                }}
              >
                清空回收站
              </Button>
            </div>
          )}
          {!data?.items.length && !ws.archived?.length && <small>暂无移除的资源</small>}
          {[
            ...(data?.items ?? []),
            ...(ws.archived ?? []).map((p) => ({ ...p, kind: 'project', state: 'trash' })),
          ].map((r) => (
            <div className="row" key={r.id}>
              {r.kind !== 'project' && (
                <input
                  type="checkbox"
                  checked={selected.includes(r.id)}
                  onChange={(e) =>
                    pick(e.target.checked ? [...selected, r.id] : selected.filter((x) => x !== r.id))
                  }
                />
              )}
              <span className="grow">
                {r.kind === 'project' ? '项目 · ' : r.state === 'remove' ? '已移除 · ' : ''}
                {r.name}
              </span>
              <Button
                onClick={() =>
                  run(() =>
                    operating((r.kind === 'project' ? '/projects/' : '/items/') + r.id, {
                      action: 'restore',
                    }),
                  )
                }
              >
                <RotateCcw />
                恢复
              </Button>
              <Button
                variant="danger"
                onClick={() => manage(r, r.state === 'trash' ? 'purge' : 'trash')}
              >
                {r.state === 'trash' ? '永久删除' : '移入回收站'}
              </Button>
            </div>
          ))}
        </>
      ) : (
        <form
          className="stack gap"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          {mode === 'item' && target && (
            <>
              {ws.resources.find((v) => v.id === target.id)?.file && (
                <p className="path">
                  {project.path} / resources / {ws.resources.find((v) => v.id === target.id)?.file}
                </p>
              )}
              <b>{target.name}</b>
              {!option && (
                <div className="stack gap">
                  <Button onClick={() => action('rename')}>重命名</Button>
                  <Button onClick={() => action('remove')}>从项目移除</Button>
                  <Button
                    variant="danger"
                    onClick={() => {
                      dialog()
                      removeItems([target.id])
                    }}
                  >
                    <Trash2 />
                    移入回收站
                  </Button>
                </div>
              )}
              {(option === 'remove' || option === 'trash') && (
                <p>
                  {option === 'remove'
                    ? '从工作台隐藏，可在项目与存储中重新加入。'
                    : '可在项目与存储中恢复，永久删除需要另行确认。'}
                  {target.kind === 'table' ? '关联的查询、图表和报告会一同隐藏。' : ''}
                  外部原文件保持原样。
                </p>
              )}
            </>
          )}
          {critical && (
            <label>
              {mode === 'prune'
                ? '将清理旧资源修订及未被引用的数据版本。'
                : '永久删除受管理的数据、历史和关联资源。'}
              此操作不可撤销。
            </label>
          )}
          {(['project', 'rename', 'folder', 'copy', 'saveAs', 'migrate', 'backup'].includes(mode) ||
            option === 'rename') && (
            <label>
              {mode === 'backup' || mode === 'migrate' ? '新文件夹名称' : '名称'}
              <input
                autoFocus
                required
                placeholder="输入项目名称"
                maxLength={150}
                value={name}
                onChange={(e) => edit(e.target.value)}
              />
            </label>
          )}
          {['project', 'open', 'copy', 'saveAs', 'migrate', 'backup'].includes(mode) && (
            <>
              <small>
                {mode === 'open'
                  ? '选择项目文件夹或本机备份。迁入的完整目录与备份会在同级目录恢复为独立副本。'
                  : '保存位置 · 在所选目录下创建新文件夹'}
              </small>
              {mode === 'project' && !prefs.ask ? (
                <details>
                  <summary>修改默认位置</summary>
                  <Directory path={path} update={choose} />
                </details>
              ) : (
                <Directory path={path} update={choose} />
              )}
              {mode !== 'open' && name && badName.test(name) && (
                <p className="err">请更换文件夹名，不能使用保留名、特殊字符或以空格和点结尾。</p>
              )}
              {mode !== 'open' && (
                <p className="path">
                  最终项目路径 · {joinPath(path || ws.defaultPath || '', name || '项目名称')}
                </p>
              )}
              {mode === 'migrate' && <p>复制完成后切换到新位置，原目录保留为安全副本。</p>}
            </>
          )}
          {mode === 'memory' && (
            <label>
              项目内请求都会包含以下文字，请勿填写敏感信息
              <textarea
                rows={8}
                maxLength={4000}
                value={memory}
                onChange={(e) => remember(e.target.value)}
                placeholder="填写指标定义、数据范围和时间口径。"
              />
            </label>
          )}
          {mode === 'reference' && (
            <label>
              本机文件完整路径
              <input value={path} onChange={(e) => choose(e.target.value)} />
              仅生成分析快照。原文件不会被复制或删除，外部变更需重新导入。
            </label>
          )}
          {response ? (
            <p>{response}</p>
          ) : (
            (mode !== 'item' || option) && (
              <div className="actions">
                <Button onClick={() => dialog()}>取消</Button>
                <Button
                  type="submit"
                  variant={critical ? 'danger' : 'default'}
                  disabled={
                    !!busy ||
                    (['project', 'folder', 'copy', 'saveAs', 'migrate', 'backup'].includes(mode) &&
                      badName.test(name)) ||
                    (['reference', 'open'].includes(mode) && !path)
                  }
                >
                  {ok}
                </Button>
              </div>
            )
          )}
        </form>
      )}
    </Modal>
  )
}
export function DraftList() {
  const { drafts, ws, pid } = useStore()
  const valid = Object.values(drafts).filter(
    (v) =>
      (v.tab.kind === 'live' || ws.datasets.some((d) => d.project === pid && v.tab.did === d.id)) &&
      (!v.tab.rid || ws.resources.some((r) => v.tab.rid === r.id)),
  )
  if (!valid.length) return null
  return (
    <details className="drafts" open>
      <summary>未保存的草稿 · {valid.length}</summary>
      {valid.map((v) => (
        <div className="row" key={v.tab.key}>
          <button className="tree-child" onClick={() => restoreDraft(v)}>
            <FilePlus2 />
            <span>{v.name}</span>
          </button>
          <button
            title="放弃草稿"
            onClick={() => {
              if (confirm('确定放弃未保存的内容？')) {
                draftChange(v.tab.key, null)
                reloadTab(v.tab.key)
              }
            }}
          >
            <Trash2 />
          </button>
        </div>
      ))}
    </details>
  )
}
export function Guide() {
  return (
    <Modal title="第一次分析">
      <p>
        <BookOpen /> 先选项目位置，或直接使用当前项目。
      </p>
      <p>1　导入 CSV、Excel 或 Parquet。点击字段概览检查类型。</p>
      <p>2　在表格筛选数据，再用右侧 Agent 分析。Ask 只读，Plan 可以修改方案，Agent 会实际创建资源。</p>
      <p>3　SQL 与清洗写入需要确认。数据表支持撤销，资源修订可在编辑器恢复。</p>
      <p>4　用 Ctrl K 查找命令和资源，Ctrl S 保存，Ctrl Enter 执行选中的 SQL。</p>
      <Button variant="default" onClick={() => dialog()}>
        开始使用
      </Button>
    </Modal>
  )
}
export function Maintenance() {
  const { pid, busy, drafts } = useStore()
  const [version, refreshStats] = useState(0)
  const path = '/maintenance/' + pid
  const { data } = useLoad<Record<string, number>>(path + '?v=' + version)
  const [note, status] = useState('')
  const labels = {
    project: '原件与资源',
    snapshots: '数据快照',
    history: '历史版本（含旧快照）',
    chat: 'AI 对话',
    tools: '工具与执行记录',
    sql: 'SQL 历史',
    drafts: '未保存草稿',
    trash: '回收站',
    temp: '临时文件',
    cache: '无效缓存',
    unused: '无引用快照',
  }
  function clean(action: string, days = 0) {
    const estimated = data?.[action] ?? 0
    if (
      action !== 'policy' &&
      !confirm(
        '清理' +
          (action === 'vacuum' ? '索引空闲空间' : labels[action as keyof typeof labels]) +
          '？' +
          (estimated
            ? ' 预计涉及 ' + mb(estimated + (action === 'chat' ? (data?.tools ?? 0) : 0))
            : '') +
          ' 此操作不可撤销。',
      )
    )
      return
    void run(async () => {
      const answer = await request<{ freed: number }>(path, { action, days })
      status(
        action === 'policy'
          ? '已保存保留策略'
          : '已清理 · 磁盘实际减少 ' + answer.freed.toLocaleString() + ' 字节',
      )
      if (action === 'chat') window.dispatchEvent(new Event('aether-history-cleared'))
      refreshStats(version + 1)
    })
  }
  const temporary = Object.values(drafts).filter((v) => !v.tab.rid)
  return (
    <Modal title="存储与清理">
      <small>
        当前项目 · 文件按实际大小统计，记录按 UTF-8
        内容统计。历史版本与回收站包含在文件用量中，缓存和临时文件为本机共享。
      </small>
      {Object.entries(labels).map(([k, label]) => (
        <div key={k} className="row">
          <span className="grow">{label}</span>
          <small>{data ? (data[k] || 0).toLocaleString() + ' B' : '…'}</small>
          {['chat', 'sql', 'temp', 'cache', 'unused'].includes(k) && (
            <Button disabled={!!busy || !data?.[k]} onClick={() => clean(k)}>
              清理
            </Button>
          )}
        </div>
      ))}
      <div className="row">
        <Button onClick={() => dialog('storage')}>回收站与历史版本</Button>
        <Button
          onClick={() => {
            useStore.setState({ logs: [] })
            status('已清空工作台日志')
          }}
        >
          清空执行日志
        </Button>
        <Button disabled={!!busy} onClick={() => clean('vacuum')}>
          压缩索引
        </Button>
      </div>
      <Button
        disabled={!temporary.length}
        onClick={() => {
          if (confirm('放弃 ' + temporary.length + ' 份未保存的新建草稿？'))
            void run(async () => {
              for (const v of temporary) {
                draftChange(v.tab.key, null)
                closeTab(v.tab.key)
              }
              await flushDrafts()
              refreshStats(version + 1)
            })
        }}
      >
        清理临时草稿 ({temporary.length})
      </Button>
      <label>
        启动时自动清理已完成、已取消会话与 SQL 记录
        <select
          value={data?.days ?? 0}
          disabled={!!busy}
          onChange={(e) => clean('policy', +e.target.value)}
        >
          {[0, 7, 30, 90].map((n) => (
            <option value={n} key={n}>
              {n ? '保留最近 ' + n + ' 天' : '永久保留 · 自动清理关闭'}
            </option>
          ))}
        </select>
      </label>
      <small>
        SQLite 删除记录后可复用内部空间。压缩索引会暂时占用磁盘并锁定本机索引，请在空闲时执行。
      </small>
      {note && <p>{note}</p>}
    </Modal>
  )
}

const badName = /[<>:"/\\|?*\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i
function joinPath(parent: string, name: string) {
  const slash = /^[a-z]:/i.test(parent) ? '\\' : '/'
  return parent.replace(/[\\/]+$/, '').replace(/[\\/]/g, slash) + slash + name
}
const defaults = {
  directory: '',
  ask: true,
  remember: true,
  autosave: true,
  interval: 60,
  backup: false,
  keep: 3,
  restore: true,
  tabs: true,
}
export function projectPrefs(): typeof defaults {
  try {
    return { ...defaults, ...JSON.parse(platform.get('projectPrefs', '{}')) }
  } catch {
    return defaults
  }
}
export function ProjectSettings() {
  const [v, edit] = useState(projectPrefs)
  function change(p: Partial<typeof defaults>) {
    const next = { ...v, ...p }
    edit(next)
    platform.set('projectPrefs', JSON.stringify(next))
  }
  return (
    <details>
      <summary>项目与文件</summary>
      <p>默认项目保存目录</p>
      <Directory path={v.directory} update={(directory) => change({ directory })} />
      <div className="form-grid">
        {(
          [
            ['ask', '每次询问位置'],
            ['remember', '记住上次目录'],
            ['restore', '恢复上次项目'],
            ['tabs', '恢复工作区标签页'],
            ['autosave', '自动保存项目清单'],
            ['backup', '保存时自动备份'],
          ] as const
        ).map(([k, label]) => (
          <label key={k}>
            <input type="checkbox" checked={v[k]} onChange={(e) => change({ [k]: e.target.checked })} />
            {label}
          </label>
        ))}
        <label>
          保存间隔（秒）
          <input
            type="number"
            min={10}
            defaultValue={v.interval}
            onBlur={(e) => change({ interval: Math.max(10, +e.target.value) })}
          />
        </label>
        <label>
          备份保留数
          <input
            type="number"
            min={1}
            max={30}
            defaultValue={v.keep}
            onBlur={(e) => change({ keep: Math.min(30, Math.max(1, Math.floor(+e.target.value))) })}
          />
        </label>
      </div>
      <small>草稿与数据版本实时登记。旧版共用根目录的项目请先迁移或另存为，再复制完整目录。</small>
    </details>
  )
}
export async function saveProject() {
  const { pid } = get(),
    prefs = projectPrefs()
  await flushDrafts()
  await request('/projects/' + pid, { action: 'save', backups: prefs.backup ? prefs.keep : 0 })
}
