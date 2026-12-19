import { create } from 'zustand'
import { request, type Workspace, type Dataset, type Filter, type Resource } from '@aether/api-client'
import { platform } from './platform'
export type Kind = Resource['kind'] | 'table' | 'profile' | 'history' | 'clean' | 'home' | 'live'
export type Tab = {
  key: string
  kind: Kind
  title: string
  did?: string
  rid?: string
  initial?: Record<string, unknown>
  stamp?: number
}
type Entry = { time: string; message: string; error: boolean }
export type Draft = {
  name: string
  version: number
  body: Record<string, unknown>
  revision?: number | null
  tab: Tab
}
type State = {
  draftsFor?: string
  drafts: Record<string, Draft>
  editor?: Record<string, unknown>
  assistantPrompt?: string
  compact: boolean
  ws: Workspace
  pid: string
  active: string
  tabs: Tab[]
  logs: Entry[]
  busy: number
  toast?: Entry
  undoTrash?: { pid: string; ids: string[] }
  connected: boolean
  dark: boolean
  left: boolean
  right: boolean
  bottom: boolean
  dialog: string
  modalArg?: unknown
  selection?: { row?: number; field?: string }
  filters: Filter[]
  search: string
  total?: number
}
const home: Tab = { key: 'home', title: '工作台', kind: 'home' }
const width = window.innerWidth
const initial: State = {
  drafts: {},
  compact: platform.get('compact') === '1',
  ws: { preferences: null, projects: [], datasets: [], resources: [] },
  pid: platform.get('pid'),
  active: 'home',
  tabs: [home],
  logs: [],
  busy: 0,
  connected: false,
  dark: platform.get('theme') === 'dark',
  left: width >= 900 && platform.get('left') !== '0',
  right: width >= 1100 && platform.get('right') !== '0',
  bottom: platform.get('bottom') === '1',
  dialog: '',
  filters: [],
  search: '',
}
export const useStore = create<State>(() => initial)
export const set = useStore.setState,
  get = useStore.getState
export function current(s: State = get()) {
  return s.tabs.find((t) => t.key === s.active) ?? home
}
export function dataset(s: State = get()) {
  return s.ws.datasets.find((d) => d.id === current(s).did)
}
export function dialog(name = '', modalArg?: unknown) {
  set({ dialog: name, modalArg })
}
export function log(message: string, error = false, notice = false) {
  const entry = { time: new Date().toLocaleTimeString('zh-CN', { hour12: false }), message, error }
  set((s) => ({
    logs: [entry, ...s.logs.slice(0, 199)],
    ...(notice || error ? { toast: entry, undoTrash: undefined } : {}),
  }))
  if (error || notice)
    setTimeout(
      () => {
        if (get().toast === entry) set({ toast: undefined })
      },
      error ? 7000 : 6500,
    )
}
export const fail = (err: unknown) => log(err instanceof Error ? err.message : String(err), true)
export async function run<T>(work: () => Promise<T>, label?: string) {
  set((s) => ({ busy: s.busy + 1 }))
  try {
    const result = await work()
    if (label) log(label, false, true)
    return result
  } catch (e) {
    fail(e)
  } finally {
    set((s) => ({ busy: s.busy - 1 }))
  }
}
const cleared = { selection: undefined, filters: [], search: '', total: undefined }
export function persist() {
  const { pid, tabs, active } = get()
  platform.set('pid', pid)
  platform.set(
    'tabs:' + pid,
    JSON.stringify({
      tabs: tabs.map(({ initial, ...t }) =>
        t.kind === 'live' ? { ...t, initial: { source: initial?.source, sql: initial?.sql } } : t,
      ),
      active,
    }),
  )
}
export function switchProject(pid: string, restore = true) {
  void flushDrafts()
  const { ws } = get()
  let tabs: Tab[] = [],
    active = ''
  try {
    const saved = restore ? JSON.parse(platform.get('tabs:' + pid, '{}')) : {}
    tabs = (saved.tabs ?? []).filter(
      (t: Tab) =>
        t.kind === 'home' ||
        t.kind === 'live' ||
        (ws.datasets.some((d) => d.project === pid && d.id === t.did) &&
          (!t.rid || ws.resources.some((r) => r.id === t.rid))),
    )
    active = saved.active
  } catch {
    /* Ignore obsolete preferences. */
  }
  if (!tabs.length) {
    const d = ws.datasets.find((d) => d.project === pid && !d.temporary)
    tabs = d ? [{ key: 'table:' + d.id, kind: 'table', title: d.name, did: d.id }] : [home]
  }
  if (!tabs.some((t) => t.key === active)) active = tabs[0].key
  set({ pid, tabs, active, ...cleared, editor: undefined, drafts: {}, draftsFor: undefined })
  request<Record<string, Draft>>('/drafts/' + pid)
    .then((drafts) => {
      if (get().pid === pid) set({ draftsFor: pid, drafts: { ...drafts, ...get().drafts } })
    })
    .catch((e) => {
      if (get().pid === pid) set({ draftsFor: pid })
      fail(e)
    })
  persist()
}
export async function refresh() {
  const ws = await request<Workspace>('/workspace')
  if (!get().connected && ws.preferences) {
    platform.hydrate(ws.preferences)
    set({
      pid: platform.get('pid'),
      compact: platform.get('compact') === '1',
      bottom: platform.get('bottom') === '1',
      dark: platform.get('theme') === 'dark',
      left: innerWidth >= 900 && platform.get('left') !== '0',
      right: innerWidth >= 1100 && platform.get('right') !== '0',
    })
  }
  set({ ws, connected: true })
  for (const t of get().tabs)
    if (
      (t.did && !ws.datasets.some((d) => d.id === t.did)) ||
      (t.rid && !ws.resources.some((r) => r.id === t.rid))
    )
      closeTab(t.key)
  if (!get().pid || !ws.projects.find((p) => p.id === get().pid)) switchProject(ws.projects[0].id)
}
export async function boot() {
  try {
    await refresh()
    const prefs = JSON.parse(platform.get('projectPrefs', '{}'))
    switchProject(
      prefs.restore === false ? get().ws.projects.at(-1)!.id : get().pid,
      prefs.tabs !== false,
    )
    log('本地工作台已连接')
  } catch {
    set({ connected: false })
    log('无法连接本地服务，请检查后端并重试', true)
  }
}
export const titles: Record<Kind, string> = {
  home: '工作台',
  live: '实时查询',
  table: '数据表',
  profile: '字段概览',
  history: '版本记录',
  query: 'SQL 查询',
  analysis: '分析',
  clean: '清洗预览',
  chart: '图表',
  report: '报告',
}
export function open(
  kind: Kind,
  d = dataset(),
  rid?: string,
  title?: string,
  initial?: Record<string, unknown>,
) {
  if (!d && kind !== 'home' && kind !== 'live') {
    log('请先导入或打开数据集', false, true)
    return
  }
  const key =
    kind === 'home'
      ? 'home'
      : kind +
        ':' +
        (rid ??
          (['query', 'report', 'chart', 'analysis', 'live'].includes(kind)
            ? crypto.randomUUID()
            : d!.id))
  const tab: Tab = {
    kind,
    key,
    did: kind === 'home' || kind === 'live' ? undefined : d?.id,
    rid,
    title: title ?? (kind === 'table' ? d!.name : titles[kind]),
    initial,
  }
  const previous = get().tabs.filter((t) => t.kind !== 'home' || kind === 'home')
  const tabs = previous.some((t) => t.key === key)
    ? previous.map((t) => (t.key === key && initial ? tab : t))
    : [...previous, tab]
  set({
    tabs,
    active: key,
    editor: key === get().active ? get().editor : undefined,
    ...(current().did !== tab.did ? cleared : {}),
  })
  persist()
}
export function activate(key: string) {
  if (!get().tabs.some((t) => t.key === key)) return
  const old = current().did
  set({ active: key, editor: key === get().active ? get().editor : undefined })
  if (old !== current().did) set(cleared)
  persist()
}
export function closeTab(key: string) {
  let tabs = get().tabs.filter((t) => t.key !== key)
  if (!tabs.length) tabs = [home]
  const active = get().active === key ? tabs[tabs.length - 1].key : get().active
  const reset = current().did !== tabs.find((t) => t.key === active)?.did
  set({
    tabs,
    active,
    editor: key === get().active ? undefined : get().editor,
    ...(reset ? cleared : {}),
  })
  persist()
}
export function updateDataset(d: Dataset) {
  set((s) => ({
    ws: { ...s.ws, datasets: s.ws.datasets.map((x) => (x.id === d.id ? d : x)) },
    selection: undefined,
    total: undefined,
    filters: s.filters.filter((f) => f.field in d.fields),
  }))
}
export function panel(side: 'left' | 'right' | 'bottom') {
  const value = !get()[side]
  set({
    [side]: value,
    ...(window.innerWidth < 900 && side !== 'bottom' && value
      ? { [side === 'left' ? 'right' : 'left']: false }
      : {}),
  })
  platform.set(side, value ? 1 : 0)
}

export function reloadTab(key: string, name?: string) {
  set((s) => ({
    tabs: s.tabs.map((t) => (t.key === key ? { ...t, stamp: Date.now(), title: name ?? t.title } : t)),
  }))
  persist()
}
export function restoreDraft(draft: Draft) {
  const t = draft.tab
  if (!get().tabs.some((v) => v.key === t.key)) set((s) => ({ tabs: [...s.tabs, t] }))
  activate(t.key)
}
let queue = Promise.resolve()
const pending: Record<string, Record<string, Draft | null>> = {}
let timer = 0
export function flushDrafts() {
  clearTimeout(timer)
  for (const pid of Object.keys(pending)) {
    const changes = pending[pid]
    delete pending[pid]
    queue = queue
      .then(async () => {
        await request('/drafts/' + pid, changes)
      })
      .catch(fail)
  }
  return queue
}
window.addEventListener('pagehide', () => {
  for (const [pid, body] of Object.entries(pending))
    navigator.sendBeacon(
      '/api/drafts/' + pid,
      new Blob([JSON.stringify(body)], { type: 'application/json' }),
    )
})
export function draftChange(key: string, value: Draft | null) {
  const { pid, drafts } = get()
  const next = { ...drafts }
  if (value) next[key] = value
  else delete next[key]
  set({ drafts: next })
  ;(pending[pid] ??= {})[key] = value
  clearTimeout(timer)
  timer = window.setTimeout(flushDrafts, 280)
}
export function reveal() {
  return run(() => request('/projects/' + get().pid, { action: 'reveal' }))
}
