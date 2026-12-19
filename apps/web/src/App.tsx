import { Live, SourceDialog, SourceTree, loadSources, useSources } from './Sources'
import { useState, useEffect, Suspense } from 'react'
import {
  ProjectSettings,
  projectPrefs,
  saveProject,
  ProjectDialog,
  DraftList,
  Guide,
  removeItems,
  Maintenance,
} from './Workspace'
import { request, type Dataset } from '@aether/api-client'
import {
  ChartColumn,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  CircleCheck,
  CloudCheck,
  Database,
  FileChartColumn,
  Files,
  FileText,
  FileUp,
  Folder,
  FolderOpen,
  FolderPlus,
  History,
  House,
  LayoutDashboard,
  LoaderCircle,
  ListTree,
  Moon,
  PanelBottom,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  Settings2,
  Sun,
  Table2,
  Terminal,
  Trash2,
  X,
  WandSparkles,
  SquareTerminal,
  Braces,
  HardDrive,
} from 'lucide-react'
import { Button, Icon, Modal, Menu, Busy, Resizer, Notice } from './ui'
import { platform } from './platform'
import {
  dialog,
  open,
  get,
  set,
  useStore,
  reveal,
  refresh,
  boot,
  run,
  activate,
  switchProject,
  panel,
  current,
  dataset,
  closeTab,
  titles,
  type Tab,
} from './store'
import { DataGrid, Profile, HistoryView, DataDialog } from './DataView'
import { ExportSettings, ExportNotice } from './Export'
import { Welcome, ImportDialog, uploadFile } from './Welcome'
import { Clean } from './Clean'
import { Document } from './Resources'
import { Agent, ModelDialog } from './Agent'

const icons = {
  home: House,
  live: Database,
  table: Table2,
  profile: ListTree,
  history: History,
  query: SquareTerminal,
  analysis: Braces,
  clean: WandSparkles,
  chart: ChartColumn,
  report: FileText,
}
const groups = ['table', 'query', 'analysis', 'chart', 'dashboard', 'report'] as const
const groupLabels = ['数据集', 'SQL 查询', 'Python 与统计', '数据可视化', '仪表盘', '分析报告']
function theme() {
  const dark = !get().dark
  set({ dark })
  platform.set('theme', dark ? 'dark' : 'light')
}
function Header() {
  const { ws, pid, dark, left, right, bottom } = useStore()
  return (
    <header>
      <div className="brand">
        <img className="brand-mark" src="/mark.svg" alt="Aether" />
        <img className="brand-name" src="/wordmark.svg" alt="" />
      </div>
      <span className="divider" />
      <Menu
        trigger={
          <Button
            variant="ghost"
            className="project-btn"
            title={ws.projects.find((p) => p.id === pid)?.path}
          >
            <Folder />
            {ws.projects.find((p) => p.id === pid)?.name ?? '本地项目'}
            <ChevronDown />
          </Button>
        }
        items={[
          ...ws.projects
            .filter((p) => !p.hidden || p.id === pid)
            .map(
              (p) =>
                [
                  <>
                    <FolderOpen />
                    {p.name}
                    {p.id === pid && <CircleCheck className="accent" />}
                  </>,
                  () => {
                    switchProject(p.id)
                    void run(() => request('/projects/' + p.id, { action: 'recent' }))
                  },
                ] as [React.ReactNode, () => void],
            ),
          null,
          [
            <>
              <FolderPlus />
              新建项目
            </>,
            () => dialog('project'),
          ],
          [
            <>
              <FolderOpen />
              打开已有项目
            </>,
            () => dialog('open'),
          ],
          [
            <>
              <HardDrive />
              项目与存储
            </>,
            () => dialog('storage'),
          ],
          ['保存项目', () => run(saveProject, '已保存项目')],
          ['项目另存为', () => dialog('saveAs')],
          [
            '关闭当前项目',
            () =>
              run(async () => {
                await saveProject()
                const other = ws.projects.find((p) => p.id !== pid && !p.hidden)
                if (other) switchProject(other.id)
                else {
                  set({ tabs: [], active: '' })
                  open('home')
                }
              }),
          ],
          [
            '从最近列表移除',
            () =>
              run(async () => {
                await request('/projects/' + pid, { action: 'hide' })
                await refresh()
                const other = ws.projects.find((p) => p.id !== pid && !p.hidden)
                if (other) switchProject(other.id)
              }, '项目文件已保留'),
          ],
          ['在文件资源管理器中打开', reveal],
          ['项目记忆与业务规则', () => dialog('memory')],
        ]}
      />
      <button className="command" onClick={() => dialog('search')} aria-label="搜索项目资源">
        <Search />
        <span>搜索项目资源</span>
        <kbd>Ctrl K</kbd>
      </button>
      <div className="grow" />
      <Icon title={dark ? '浅色主题' : '深色主题'} onClick={theme}>
        {dark ? <Sun /> : <Moon />}
      </Icon>
      <span className="divider" />
      <Icon title="资源管理器" className={left ? '' : 'muted'} onClick={() => panel('left')}>
        <PanelLeft />
      </Icon>
      <Icon title="底部面板" className={bottom ? 'accent' : ''} onClick={() => panel('bottom')}>
        <PanelBottom />
      </Icon>
      <Icon title="Agent 面板" className={right ? '' : 'muted'} onClick={() => panel('right')}>
        <PanelRight />
      </Icon>
    </header>
  )
}
function newItems(d?: Dataset): [React.ReactNode, () => void, boolean?][] {
  return [
    [
      <>
        <Braces />
        统计与 Python
      </>,
      () => open('analysis'),
      !d,
    ],
    [
      <>
        <ChartColumn />
        新建图表
      </>,
      () => open('chart'),
      !d,
    ],
    [
      <>
        <FileText />
        新建报告
      </>,
      () => open('report'),
      !d,
    ],
    [
      <>
        <SquareTerminal />
        新建 SQL 查询
      </>,
      () => open('query'),
      !d,
    ],
    [
      <>
        <FileUp />
        导入文件
      </>,
      platform.pickFile,
    ],
    [
      <>
        <Database />
        连接数据库
      </>,
      () => dialog('source'),
    ],
    [
      <>
        <FolderPlus />
        新建项目
      </>,
      () => dialog('project'),
    ],
  ]
}
function Rail() {
  const { left, compact } = useStore(),
    d = dataset()
  return (
    <nav className={'rail ' + (compact ? 'compact' : '')}>
      <Icon
        title={compact ? '展开导航' : '折叠导航'}
        onClick={() => {
          set({ compact: !compact })
          platform.set('compact', compact ? 0 : 1)
        }}
      >
        <ChevronsDownUp />
      </Icon>
      <Icon title="项目资源" className={left ? 'chosen' : ''} onClick={() => panel('left')}>
        <Files />
      </Icon>
      <Icon title="导入数据" onClick={platform.pickFile}>
        <FileUp />
      </Icon>
      {d && (
        <>
          <Icon title="SQL 查询" onClick={() => open('query')}>
            <SquareTerminal />
          </Icon>
          <Icon title="统计与 Python" onClick={() => open('analysis')}>
            <Braces />
          </Icon>
          <Icon title="新建图表" onClick={() => open('chart')}>
            <ChartColumn />
          </Icon>
          <Icon title="新建报告" onClick={() => open('report')}>
            <FileText />
          </Icon>
          <Icon title="数据清洗" onClick={() => open('clean')}>
            <WandSparkles />
          </Icon>
          <Icon title="字段概览" onClick={() => open('profile')}>
            <ListTree />
          </Icon>
          <Icon title="版本历史" onClick={() => open('history')}>
            <History />
          </Icon>
        </>
      )}
      <div className="grow" />
      <Icon title="项目与存储" onClick={() => dialog('storage')}>
        <HardDrive />
      </Icon>
      <Icon title="执行日志" onClick={() => panel('bottom')}>
        <Terminal />
      </Icon>
      <Icon title="工作台设置" onClick={() => dialog('settings')}>
        <Settings2 />
      </Icon>
    </nav>
  )
}
function resources(ws: ReturnType<typeof get>['ws'], pid: string) {
  return [
    ...ws.datasets
      .filter((d) => d.project === pid && !d.temporary)
      .map((d) => ({
        id: d.id,
        kind: 'table' as const,
        group: 'table',
        name: d.name,
        run: () => open('table', d),
      })),
    ...ws.resources
      .filter((r) => r.project === pid)
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        group: r.dashboard ? 'dashboard' : r.kind,
        name: r.name,
        run: () =>
          open(
            r.kind,
            ws.datasets.find((d) => d.id === r.dataset),
            r.id,
            r.name,
          ),
      })),
  ]
}
function Tree() {
  const { pid, ws } = useStore()
  const [closed, collapse] = useState<string[]>([])
  const [selection, select] = useState<string[]>([]),
    [anchor, mark] = useState(''),
    [search, filter] = useState('')
  const all = resources(ws, pid).filter((r) => r.name.toLowerCase().includes(search.toLowerCase()))
  const visible = groups
    .flatMap((k) => (closed.includes(k) ? [] : all.filter((r) => r.group === k)))
    .map((r) => r.id)
  const selected = selection.filter((id) => visible.includes(id))
  const trash = (ids: string[], hard = false) => {
    if (ids.length) {
      void removeItems(ids, hard)
      select([])
    }
  }

  return (
    <aside className="tree">
      <div className="pane-title">
        资源管理器
        <div className="grow" />
        <Icon
          title="全部折叠或展开"
          onClick={() => collapse(closed.length === groups.length ? [] : [...groups])}
        >
          <ChevronsDownUp />
        </Icon>
        <Menu
          trigger={
            <Icon title="新建资源">
              <Plus />
            </Icon>
          }
          items={newItems(dataset())}
        />
      </div>
      <div className="tree-scroll">
        <input
          className="tree-filter"
          aria-label="筛选资源"
          placeholder="筛选资源"
          value={search}
          onChange={(e) => filter(e.target.value)}
        />
        {selected.length > 1 && (
          <Button onClick={() => trash(selected)}>删除所选 {selected.length} 项</Button>
        )}
        <SourceTree />
        <DraftList />
        {groups.map((kind, i) => {
          const items = all.filter((r) => r.group === kind)
          const IconType = [
            Database,
            SquareTerminal,
            FileChartColumn,
            ChartColumn,
            LayoutDashboard,
            FileText,
          ][i]
          const expanded = !closed.includes(kind)
          return (
            <div className={'group ' + (kind === 'table' ? 'datasets' : kind)} key={kind}>
              <div className="tree-line">
                <button
                  className="tree-parent"
                  aria-expanded={expanded}
                  onClick={() =>
                    collapse(expanded ? [...closed, kind] : closed.filter((k) => k !== kind))
                  }
                >
                  {expanded && items.length ? <ChevronDown /> : <ChevronRight />}
                  <IconType className="kind" />
                  {groupLabels[i]}
                  <small>{items.length}</small>
                </button>
                {!!items.length && (
                  <Icon
                    title={'清空' + groupLabels[i]}
                    className="quick"
                    onClick={() => {
                      if (items.length > 1 || confirm('移入回收站？')) trash(items.map((r) => r.id))
                    }}
                  >
                    <Trash2 />
                  </Icon>
                )}
              </div>
              {expanded &&
                items.map((r) => (
                  <div className="tree-line" key={r.id}>
                    <button
                      onKeyDown={(e) => {
                        if (e.key === 'Delete') {
                          e.preventDefault()
                          trash(selected.includes(r.id) ? selected : [r.id], e.shiftKey)
                        }
                        if (e.key === 'F2') dialog('item', { ...r, rename: true })
                      }}
                      onDoubleClick={() => dialog('item', { ...r, rename: true })}
                      className={
                        'tree-child ' +
                        ((
                          selected.length
                            ? selected.includes(r.id)
                            : (current().rid ?? current().did) === r.id
                        )
                          ? 'selected'
                          : '')
                      }
                      key={r.id}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        if (selected.length > 1 && selected.includes(r.id)) {
                          trash(selected)
                          return
                        }
                        dialog('item', { id: r.id, name: r.name, kind: r.kind })
                      }}
                      title={r.name + ' · 右键管理'}
                      onClick={(e) => {
                        if (e.shiftKey && visible.includes(anchor)) {
                          const a = visible.indexOf(anchor),
                            b = visible.indexOf(r.id)
                          select(visible.slice(Math.min(a, b), Math.max(a, b) + 1))
                          return
                        }
                        mark(r.id)
                        if (e.ctrlKey || e.metaKey) {
                          select(
                            selected.includes(r.id)
                              ? selected.filter((id) => id !== r.id)
                              : [...selected, r.id],
                          )
                          return
                        }
                        select([r.id])
                        r.run()
                        if (innerWidth < 900) panel('left')
                      }}
                    >
                      {kind === 'table' ? <Table2 /> : <IconType />}
                      <span>{r.name}</span>
                    </button>
                    <Icon title={'删除 ' + r.name} className="quick" onClick={() => trash([r.id])}>
                      <Trash2 />
                    </Icon>
                  </div>
                ))}
            </div>
          )
        })}
      </div>
      <Button variant="ghost" onClick={() => dialog('storage')}>
        <Trash2 />
        回收站
      </Button>
      <button
        className="tree-bottom"
        title={ws.projects.find((p) => p.id === pid)?.path}
        onClick={() => dialog('storage')}
      >
        <HardDrive />
        <span>{ws.projects.find((p) => p.id === pid)?.path}</span>
      </button>
      <Resizer side="left" />
    </aside>
  )
}
function SearchDialog() {
  const [q, query] = useState('')
  const { pid, ws } = useStore()
  const commands = [
    ['新建项目', () => dialog('project')],
    ['打开已有项目', () => dialog('open')],
    ['项目与存储', () => dialog('storage')],
    ['复制导入文件', platform.pickFile],
    ['引用本地文件', () => dialog('reference')],
    ['连接数据库', () => dialog('source')],
    ['模型设置', () => dialog('model')],
    ['显示或隐藏执行日志', () => panel('bottom')],
    ['使用指南', () => dialog('guide')],
    ...(['query', 'analysis', 'chart', 'report', 'clean', 'history'] as const).map((k) => [
      titles[k],
      () => open(k),
    ]),
  ] as [string, () => void][]
  const results = [
    ...resources(ws, pid),
    ...commands.map(([name, run]) => ({ name, run, kind: 'home' as const, id: name })),
  ].filter((r) => r.name.toLowerCase().includes(q.toLowerCase()))
  return (
    <Modal title="搜索项目资源">
      <input
        autoFocus
        placeholder="搜索命令、文件或项目资源…"
        value={q}
        onChange={(e) => query(e.target.value)}
      />
      {results.map((r) => (
        <Button
          variant="ghost"
          key={r.id}
          onClick={() => {
            dialog()
            r.run()
          }}
        >
          {r.kind === 'home' ? '命令' : titles[r.kind]}　{r.name}
        </Button>
      ))}
      {!results.length && <p>没有匹配的项目资源</p>}
    </Modal>
  )
}
function Tabs() {
  const { tabs, active, drafts } = useStore()
  useEffect(() => {
    document.querySelector('.tabs .active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])
  return (
    <div className="tabs">
      {tabs.map((t) => {
        const I = icons[t.kind]
        return (
          <div key={t.key} className={'tab ' + (active === t.key ? 'active' : '')}>
            <button title={t.title} onClick={() => activate(t.key)}>
              <I />
              <span>
                {drafts[t.key] ? '● ' : ''}
                {t.title}
              </span>
            </button>
            {(t.kind !== 'home' || tabs.length > 1) && (
              <Icon title={'关闭 ' + t.title} onClick={() => closeTab(t.key)}>
                <X />
              </Icon>
            )}
          </div>
        )
      })}
      <Menu
        trigger={
          <Icon title="新建标签页">
            <Plus />
          </Icon>
        }
        items={newItems(dataset())}
      />
    </div>
  )
}
function Logs() {
  const { logs } = useStore()
  const [mode, view] = useState(0)
  const entries = logs.filter((l) => !mode || (mode === 2 ? l.error : !l.error))
  return (
    <div className="logs">
      <Resizer side="bottom" />
      <div className="row">
        {['执行日志', '输出', '错误'].map((t, i) => (
          <button key={t} onClick={() => view(i)} className={mode === i ? 'active' : ''}>
            {t}
          </button>
        ))}
        <div className="grow" />
        <Icon title="清空日志" onClick={() => set({ logs: [] })}>
          <Trash2 />
        </Icon>
        <Icon title="收起日志" onClick={() => panel('bottom')}>
          <X />
        </Icon>
      </div>
      <div className="scroll">
        {entries.map((l, i) => (
          <div key={i} className={l.error ? 'err' : ''}>
            <time>{l.time}</time>　{l.message}
          </div>
        ))}
        {!entries.length && '暂无记录'}
      </div>
    </div>
  )
}
function Status() {
  const { busy, connected, total, filters, search, drafts, active } = useStore()
  const d = dataset()
  return (
    <footer>
      <button onClick={() => panel('bottom')}>
        <SquareTerminal />
        执行日志
      </button>
      <span className="divider" />
      <span>
        {((filters.length || search) && total !== undefined ? total.toLocaleString() + ' / ' : '') +
          (d?.n ?? 0).toLocaleString()}{' '}
        行
      </span>
      <span>{Object.keys(d?.fields ?? {}).length} 列</span>
      {d && (
        <button onClick={() => open('history')}>
          <History />v{d.version}
        </button>
      )}
      <div className="grow" />
      {busy ? (
        <span>
          <LoaderCircle className="spin" />
          正在处理 {busy} 项任务
        </span>
      ) : (
        connected && (
          <span>
            <CloudCheck />
            {drafts[active]
              ? '未保存 · 草稿自动保留'
              : Object.keys(drafts).length
                ? Object.keys(drafts).length + ' 份草稿'
                : '已保存'}
          </span>
        )
      )}
      <span className="divider" />
      <button onClick={connected ? undefined : boot} disabled={connected}>
        <i className={connected ? 'online' : ''} />
        {connected ? '本地运行中' : '重新连接'}
      </button>
    </footer>
  )
}
function View({ tab, d }: { tab: Tab; d?: Dataset }) {
  if (tab.kind === 'live') return <Live tab={tab} />
  if (!d) return <Welcome />
  if (tab.kind === 'table') return <DataGrid d={d} />
  if (tab.kind === 'clean') return <Clean tab={tab} d={d} />
  if (['query', 'chart', 'report', 'analysis'].includes(tab.kind))
    return get().draftsFor !== get().pid ? <Busy /> : <Document tab={tab} d={d} />
  if (tab.kind === 'profile') return <Profile d={d} />
  if (tab.kind === 'history') return <HistoryView d={d} />
  return <Welcome />
}
function Settings() {
  const { dark } = useStore()
  return (
    <Modal title="工作台设置">
      <Button onClick={() => dialog('guide')}>快速使用指南</Button>
      <div className="row spread">
        外观主题
        <Button onClick={theme}>
          {dark ? <Sun /> : <Moon />}切换到{dark ? '浅色' : '深色'}
        </Button>
      </div>
      <Button
        onClick={() => {
          for (const k of ['left', 'right', 'bottom']) {
            document.documentElement.style.removeProperty('--' + k + '-size')
            platform.set(k + '-size', '')
          }
          platform.set('left', 1)
          platform.set('right', 1)
          set({ left: innerWidth >= 900, right: innerWidth >= 1100, bottom: false })
          dialog()
        }}
      >
        恢复面板布局
      </Button>
      <Button onClick={() => dialog('model')}>模型设置</Button>
      <Button onClick={() => dialog('maintenance')}>存储与清理</Button>
      <ProjectSettings />
      <ExportSettings />
      <p>Aether 2.2.0 · 数据与版本保存在本机</p>
    </Modal>
  )
}
export function App() {
  const { left, right, bottom, dark, dialog: modal, active, connected } = useStore()
  const d = dataset(),
    tab = current()
  const pid = useStore((s) => s.pid)
  useEffect(() => {
    useSources.setState({ items: [], words: {} })
    if (pid && connected) void run(loadSources)
  }, [pid, connected])
  useEffect(() => {
    if (!pid || !connected) return
    let last = Date.now(),
      saving = false
    const timer = setInterval(async () => {
      const prefs = projectPrefs()
      if (!saving && prefs.autosave && Date.now() - last >= prefs.interval * 1000) {
        saving = true
        await run(saveProject)
        saving = false
        last = Date.now()
      }
    }, 2000)
    const flushManifest = () => {
      if (projectPrefs().autosave)
        void fetch('/api/projects/' + pid, {
          method: 'POST',
          body: JSON.stringify({ action: 'save' }),
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
        }).catch(() => {})
    }
    window.addEventListener('pagehide', flushManifest)
    return () => {
      clearInterval(timer)
      window.removeEventListener('pagehide', flushManifest)
      if (get().pid !== pid) flushManifest()
    }
  }, [pid, connected])
  const [drag, toggle] = useState(false)
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])
  useEffect(() => platform.setTitle(tab.title), [tab.title])
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        if (!get().dialog) {
          const save = document.querySelector<HTMLButtonElement>('main [data-save]')
          if (save) save.click()
          else run(saveProject, '已保存项目')
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        dialog('search')
      }
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [])
  return (
    <div
      className="app"
      onDragOver={(e) => {
        e.preventDefault()
        if (e.dataTransfer.types.includes('Files')) toggle(true)
      }}
      onDragLeave={(e) => {
        if (!e.relatedTarget) toggle(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        toggle(false)
        const file = e.dataTransfer.files[0]
        if (file) uploadFile(file)
      }}
    >
      <input
        type="file"
        id="file-input"
        hidden
        accept=".xlsx,.csv,.parquet"
        onChange={(e) => {
          const f = e.target.files?.[0]
          if (f) uploadFile(f)
          e.target.value = ''
        }}
      />
      <Header />
      <div className="work">
        <Rail />
        {left && <Tree />}
        <main>
          <Tabs />
          <div className="fill stack">
            {!connected ? (
              <div className="center">
                <Button onClick={boot}>连接本地服务</Button>
              </div>
            ) : (
              <Suspense fallback={<Busy />}>
                <View key={active + ':' + tab.stamp} d={d} tab={tab} />
              </Suspense>
            )}
          </div>
          {bottom && <Logs />}
        </main>
        <aside className="agent" style={{ display: right ? 'flex' : 'none' }}>
          <Resizer side="right" />
          <Agent />
        </aside>
      </div>
      <Status />
      {modal === 'maintenance' ? (
        <Maintenance />
      ) : modal === 'source' ? (
        <SourceDialog />
      ) : modal === 'search' ? (
        <SearchDialog />
      ) : modal === 'settings' ? (
        <Settings />
      ) : modal === 'model' ? (
        <ModelDialog />
      ) : modal === 'guide' ? (
        <Guide />
      ) : ['project', 'saveAs', 'storage', 'memory', 'open', 'reference', 'item'].includes(modal) ? (
        <ProjectDialog />
      ) : modal === 'import' ? (
        <ImportDialog />
      ) : modal && d ? (
        <DataDialog name={modal} d={d} />
      ) : null}
      <Notice />
      <ExportNotice />
      {drag && (
        <div className="drop">
          <FileUp />
          松开以导入文件
        </div>
      )}
    </div>
  )
}
