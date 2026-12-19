import { ResultMenu } from './ResultMenu'
import { saveFile } from './Export'
import { lazy, Suspense, useEffect, useState, useRef } from 'react'
import { Play, Save, RefreshCcw } from 'lucide-react'
import { request, type Resource, type Dataset } from '@aether/api-client'
import { open, refresh, run, closeTab, useStore, type Tab, persist, log } from './store'
import { Code } from './SQL'
import { draftChange, flushDrafts, get, reloadTab, current, dialog } from './store'
import { Button, Busy, Table, useLoad, Menu } from './ui'

const Charts = lazy(() => import('./Charts'))
const Editor = lazy(() => import('./Editor'))
export type Result = {
  object?: Dataset
  sql: string
  version: number
  limited: boolean
  rows: Record<string, string | null>[]
  columns: string[]
}
export type DocumentProps = {
  d: Dataset
  tab: Tab
  name: string
  rename: (s: string) => void
  version: number
  initial: Record<string, unknown>
  save: (body: Record<string, unknown>, copy?: boolean) => void
}

export function useBody(props: DocumentProps, body: Record<string, unknown>) {
  const { tab, version, name } = props
  const json = JSON.stringify({ name, version, body })
  const baseline = useRef(json)
  const restored = useRef(get().drafts[tab.key])
  useEffect(() => {
    if (current().key !== tab.key) return
    useStore.setState({ editor: { ...body, kind: tab.kind, version } })
    if (json !== baseline.current) {
      draftChange(tab.key, {
        name,
        version,
        body,
        tab,
        revision:
          restored.current?.revision ?? get().ws.resources.find((r) => r.id === tab.rid)?.revision,
      })
    } else if (get().drafts[tab.key] !== restored.current) draftChange(tab.key, restored.current ?? null)
  }, [json, tab.key])
}
export function Saves({
  props,
  body,
  disabled,
}: {
  props: DocumentProps
  body: Record<string, unknown>
  disabled?: boolean
}) {
  const { tab, name, save } = props
  const [history, update] = useState<{ revision: number; name: string; updated: string }[]>([])
  useEffect(() => {
    if (tab.rid) void run(async () => update(await request('/resources/' + tab.rid + '/history')))
  }, [tab.rid])
  return (
    <>
      <Button
        data-save
        title="保存到当前项目 · Ctrl S"
        disabled={!name.trim() || disabled}
        onClick={() => save(body)}
      >
        <Save />
        保存
      </Button>
      {tab.rid && (
        <Menu
          trigger={<Button>版本 ▾</Button>}
          items={[
            ['另存为副本', () => save(body, true), !name.trim() || disabled],
            ['管理资源', () => dialog('item', { id: tab.rid, name: tab.title, kind: tab.kind })],
            ...history.map(
              (h) =>
                [
                  '恢复 r' + h.revision + ' · ' + h.name + ' · ' + h.updated,
                  () =>
                    run(async () => {
                      if (!confirm('恢复该版本？当前已保存内容仍可找回，未保存的草稿将被替换。')) return
                      await request('/items/' + tab.rid, { action: 'revert', revision: h.revision })
                      draftChange(tab.key, null)
                      await refresh()
                      reloadTab(tab.key, h.name)
                    }),
                ] as [string, () => void],
            ),
          ]}
        />
      )}
    </>
  )
}
export function Document({ d, tab }: { d: Dataset; tab: Tab }) {
  const [draft] = useState(() => get().drafts[tab.key])
  const [name, rename] = useState(draft?.name ?? (tab.rid ? tab.title : d.name + ' · ' + tab.title))
  const [loaded, load] = useState<Resource>()
  const [error, err] = useState('')
  const [v, version] = useState(draft?.version ?? Number(tab.initial?.version ?? d.version))
  useEffect(() => {
    if (tab.rid)
      request<Resource>('/resources/' + tab.rid)
        .then((r) => {
          load(r)
          if (!draft) {
            version(r.version)
            rename(r.name)
          }
        })
        .catch((e) => err(e.message))
  }, [tab.rid])
  if (tab.rid && !loaded) return error || <Busy />
  const initial = draft?.body ?? loaded?.body ?? tab.initial ?? {}
  const save = (body: Record<string, unknown>, copy = false) =>
    run(async () => {
      const title = copy ? name + ' 副本' : name
      const { id, path } = await request<{ id: string; path: string }>('/resources', {
        id: copy ? undefined : tab.rid,
        revision: copy ? undefined : (draft?.revision ?? loaded?.revision),
        kind: tab.kind,
        dataset: d.id,
        name: title,
        version: v,
        body,
      })
      if (!copy) draftChange(tab.key, null)
      await flushDrafts()
      await refresh()
      if (!tab.rid || copy) {
        if (!copy) closeTab(tab.key)
        open(tab.kind, d, id, title)
      } else reloadTab(tab.key, name)
      persist()
      log('已保存 · ' + path, false, true)
    })
  const props = { d, tab, name, rename, version: v, initial, save }
  return (
    <div className="stack fill">
      {v !== d.version && (
        <div className="row stale">
          来源 v{v}，当前数据已更新至 v{d.version}
          <Button onClick={() => version(d.version)}>
            <RefreshCcw />
            使用最新版本
          </Button>
        </div>
      )}
      {tab.kind === 'analysis' ? (
        <Analysis {...props} />
      ) : tab.kind === 'query' ? (
        <Code {...props} />
      ) : (
        <Suspense fallback={<Busy />}>
          <Charts {...props} />
        </Suspense>
      )}
    </div>
  )
}
type PythonResult = {
  object?: Dataset
  used: number
  total: number
  limited: boolean
  output: string
  error: string
  sql: string
}
function Analysis(props: DocumentProps) {
  const { d, initial, name, rename, version } = props
  const { busy, filters, search } = useStore()
  const columns = Object.keys(d.fields).filter((k) => /INT|DECIMAL|DOUBLE|FLOAT/.test(d.fields[k]))
  const [field, pick] = useState(String(initial.field ?? columns[0] ?? ''))
  const [other, pair] = useState(String(initial.other ?? ''))
  const [python, mode] = useState(initial.python === true || (!!initial.code && !initial.field))
  const [filtered, scope] = useState(Boolean((initial.filters as unknown[])?.length || initial.search))
  const [code, edit] = useState(
    String(
      initial.code ??
        "import statistics\n\nprint('记录数', len(rows))" +
          (columns.length
            ? '\nvalues = [float(r[' +
              JSON.stringify(columns[0]) +
              ']) for r in rows if r[' +
              JSON.stringify(columns[0]) +
              "] is not None]\nif values:\n    print('平均值', statistics.mean(values))"
            : ''),
    ),
  )
  const [result, output] = useState<PythonResult>()
  const [stats, summary] = useState<Result>()
  const [error, err] = useState('')
  const { data: status, error: unavailable } = useLoad<{ enabled: boolean; reason: string }>('/sandbox')
  const applied = filtered
    ? { filters: initial.filters ?? filters, search: initial.search ?? search }
    : {}
  const body = { field, other, code, python, ...applied }
  useBody(props, body)
  function execute() {
    run(async () => {
      err('')
      output(undefined)
      summary(undefined)
      const args = { version, ...applied }
      try {
        if (python) output(await request<PythonResult>('/data/' + d.id + '/python', { ...args, code }))
        else
          summary(
            await request<Result>('/data/' + d.id + '/stats', { ...args, field, other: other || null }),
          )
        log((python ? 'Python' : '统计分析') + ' · ' + d.name + ' v' + version + ' · 执行成功')
      } catch (e) {
        err((e as Error).message)
        throw e
      }
    })
  }
  useEffect(() => {
    output(undefined)
    summary(undefined)
    err('')
  }, [version, python, field, other, filtered])
  return (
    <>
      <div className="toolbar">
        <input
          className="doc-name"
          aria-label="资源名称"
          value={name}
          onChange={(e) => rename(e.target.value)}
        />
        <Saves props={props} body={body} />
        <div className="grow" />
        <Button
          variant="default"
          disabled={!!busy || (python ? !status?.enabled : !field)}
          onClick={execute}
        >
          <Play />
          {python ? '运行 Python' : '计算统计量'}
        </Button>
      </div>
      <div className="toolbar">
        <Button className={python ? '' : 'on'} variant="ghost" onClick={() => mode(false)}>
          描述统计
        </Button>
        <Button className={python ? 'on' : ''} variant="ghost" onClick={() => mode(true)}>
          Python
        </Button>
        <div className="grow" />
        <small>
          {d.name} · v{version}
        </small>
        {!!(filters.length || search || filtered || initial.filters) ? (
          <label>
            <input type="checkbox" checked={filtered} onChange={(e) => scope(e.target.checked)} />{' '}
            使用筛选结果
          </label>
        ) : (
          <small>全表</small>
        )}
      </div>
      {python ? (
        <>
          <div className="source-line">
            {unavailable ||
              status?.reason ||
              'WASI 隔离环境 · 禁网 · 256 MB · 6 秒 · rows 包含前 10,000 行（最多 4 MB），非空值为字符串。将字典列表赋给 result 可传给图表和 SQL'}
          </div>
          <Suspense fallback={<Busy />}>
            <Editor language="python" value={code} onChange={edit} />
          </Suspense>
          <div className="content result">
            <b>执行结果</b>
            <ResultMenu object={result?.object} />
            {result && (
              <Button
                onClick={() =>
                  saveFile(name + '.txt', () => new Blob([result.output + '\n' + result.error]))
                }
              >
                导出 TXT
              </Button>
            )}
            {result && (
              <>
                <p>
                  使用 {result.used} / {result.total} 行 {result.limited ? ' · 输出已截断' : ''}
                </p>
                <pre>{result.output}</pre>
                <pre className="err">{result.error}</pre>
              </>
            )}
            {error && <pre className="err">{error}</pre>}
          </div>
        </>
      ) : (
        <div className="content">
          {columns.length ? (
            <div className="form-grid">
              <label>
                数值字段
                <select value={field} onChange={(e) => pick(e.target.value)}>
                  {columns.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
              <label>
                相关性分析
                <select value={other} onChange={(e) => pair(e.target.value)}>
                  <option value="">不计算</option>
                  {columns.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
            </div>
          ) : (
            <p>当前没有数值字段，请先进行类型转换。</p>
          )}
          {error && <p className="err">{error}</p>}
          {stats && (
            <>
              <Button
                onClick={() =>
                  saveFile(name + '.json', () => new Blob([JSON.stringify(stats.rows, null, 2)]))
                }
              >
                导出 JSON
              </Button>
              <Table rows={Object.entries(stats.rows[0]).map(([指标, 数值]) => ({ 指标, 数值 }))} />
              <p>统计计算忽略空值。相关性不能证明因果关系。</p>
              <details>
                <summary>复核 SQL</summary>
                <pre>{stats.sql}</pre>
              </details>
            </>
          )}
        </div>
      )}
    </>
  )
}
