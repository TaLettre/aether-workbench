import { ResultMenu } from './ResultMenu'
import { openLive, useSources } from './Sources'
import { ReplyText, Threads } from './Threads'
import { useState, useRef, useEffect } from 'react'
import {
  ArrowUp,
  AtSign,
  ChartNoAxesCombined,
  ChevronDown,
  History,
  LoaderCircle,
  PanelRightClose,
  Plus,
  Settings2,
  Sparkles,
  Pause,
  Table2,
  WandSparkles,
  Workflow,
  RefreshCw,
  ArrowUpRight,
  ArrowRight,
} from 'lucide-react'
import { Button, Icon, Menu, Modal, Table } from './ui'
import { get, current, reloadTab } from './store'
import { Changes } from './SQL'
import { refresh, useStore, open, panel, dialog, log, fail, dataset, run } from './store'
import { request, type Filter } from '@aether/api-client'
import type { Result } from './Resources'
type Model = {
  provider: string
  base: string
  model: string
  key?: string
  local: boolean
  ready?: boolean
  protocol?: string
  share?: boolean
  sampleLimit?: number
  excluded?: string
  timeout?: number
  retries?: number
}
const backup: Model = {
  provider: 'DeepSeek',
  base: 'https://api.deepseek.com/v1',
  model: 'deepseek-flash',
  local: false,
}
type Reply = {
  input?: string
  inputVersion?: number
  duration?: number
  tokens?: number
  retries?: number
  object?: import('@aether/api-client').Dataset
  code?: string
  metadata?: unknown
  source?: string
  script?: { output: string; error: string; used: number; total: number }
  tool: string
  text: string
  summary?: string
  data?: Result
  resource?: string
  kind?: 'query' | 'analysis' | 'chart' | 'report'
  name?: string
  profile?: { missing: Record<string, number> }
  rule?: Record<string, unknown>
}
export type Task = {
  thread?: string
  id: string
  version: number
  dataset: string
  state: string
  body: {
    request: { local?: boolean; prompt: string; mode: string; filters: unknown[]; search: string }
    steps: string[]
    plan?: string[]
    outputs?: Reply[]
    tokens?: number
    pending?: {
      type: string
      sql?: string
      sample?: Record<string, unknown>[]
      name?: string
      body?: unknown
      changes?: React.ComponentProps<typeof Changes>['result']['changes']
    }

    result?: Reply
    error?: string
  }
}
export function ModelDialog() {
  const [m, edit] = useState(backup)
  const [presets, setPresets] = useState<Model[]>([])
  const [models, setModels] = useState<string[]>([])
  function inspect(list: boolean) {
    const { ready, ...fields } = m
    run(async () => {
      message('')
      const r = await request<{ models: string[]; tools: boolean; json: boolean }>(
        '/model/' + (list ? 'models' : 'detect'),
        { ...fields, key },
      )
      if (list) {
        setModels(r.models)
        message('已获取 ' + r.models.length + ' 个模型')
      } else
        message('函数调用 ' + (r.tools ? '通过' : '未通过') + ' · JSON ' + (r.json ? '通过' : '未通过'))
    })
  }
  const [msg, message] = useState('')
  const [key, token] = useState('')
  const busy = useStore((s) => s.busy)
  useEffect(() => {
    request<Model[]>('/model/presets').then(setPresets).catch(fail)
    request<Model>('/model')
      .then((v) => edit((old) => (old === backup ? v : old)))
      .catch(fail)
  }, [])
  function send(test: boolean) {
    const { ready, ...fields } = m
    message('')
    run(async () => {
      try {
        const res = await request<{ message?: string }>('/model' + (test ? '/test' : ''), {
          ...fields,
          key,
        })
        if (test) message(res.message ?? '已连接')
        else {
          dialog()
          log('已更新模型设置', false, true)
        }
      } catch (e) {
        message((e as Error).message)
        throw e
      }
    })
  }
  return (
    <Modal title="模型设置">
      <p>
        向所选服务发送问题、项目规则、近期问题、表名、字段、图表设置和统计摘要。默认不发送记录原文和代码。
      </p>
      {m.provider === 'Qwen' && (
        <small>
          如使用百炼工作空间专属地址，请将 Base URL 改为控制台提供的兼容地址，保留 /compatible-mode/v1。
        </small>
      )}
      <div className="row wrap">
        {presets.map((p) => (
          <Button
            key={p.provider}
            className={m.provider === p.provider ? 'on' : ''}
            onClick={() => {
              token('')
              edit({ ...p, local: false })
              setModels([])
              message('')
            }}
          >
            {p.provider}
          </Button>
        ))}
      </div>
      {(['provider', 'base', 'model'] as const).map((k, i) => (
        <label key={k}>
          {['供应商', 'Base URL', '模型 ID'][i]}
          <input
            list={k === 'model' ? 'models' : undefined}
            value={m[k]}
            onChange={(e) => {
              if (k !== 'model') {
                token('')
                setModels([])
              }
              edit({
                ...m,
                [k]: e.target.value,
                ready: k === 'model' && m.ready,
                share: k === 'model' && m.share,
              })
            }}
          />
        </label>
      ))}
      {!m.local && (
        <label>
          API Key
          <input
            type="password"
            value={key}
            autoComplete="off"
            placeholder={m.ready ? '已配置，留空沿用' : '保存到系统凭据库'}
            onChange={(e) => token(e.target.value)}
          />
        </label>
      )}
      <label>
        <input
          type="checkbox"
          checked={m.local}
          onChange={(e) => edit({ ...m, local: e.target.checked })}
        />{' '}
        本机免密模型
      </label>
      <datalist id="models">
        {models.map((v) => (
          <option value={v} key={v} />
        ))}
      </datalist>
      <label>
        <input
          type="checkbox"
          checked={!!m.share}
          onChange={(e) => edit({ ...m, share: e.target.checked })}
        />{' '}
        允许发送当前及引用的代码、报告、受限查询样本和截断的 Python 输出
      </label>
      {m.share && (
        <>
          <label>
            样本行数（0–20）
            <input
              type="number"
              min="0"
              max="20"
              value={m.sampleLimit ?? 5}
              onChange={(e) => edit({ ...m, sampleLimit: +e.target.value })}
            />
          </label>
          <label>
            排除的结果列名（英文逗号分隔）
            <input
              value={m.excluded ?? 'password,密码,手机号,身份证,token'}
              onChange={(e) => edit({ ...m, excluded: e.target.value })}
            />
          </label>
          <small>按返回列名匹配，别名、脚本输出与正文不受此限制。</small>
        </>
      )}
      <details>
        <summary>协议与能力检测</summary>
        <label>
          工具协议
          <select
            value={m.protocol ?? 'auto'}
            onChange={(e) => edit({ ...m, protocol: e.target.value })}
          >
            {['auto', 'tools', 'json', 'prompt'].map((v, i) => (
              <option key={v} value={v}>
                {['自动', 'Function Calling', 'JSON Object', '提示词 JSON'][i]}
              </option>
            ))}
          </select>
        </label>
        <div className="row">
          <label>
            超时（秒）
            <input
              type="number"
              min={5}
              max={300}
              value={m.timeout ?? 60}
              onChange={(e) => edit({ ...m, timeout: +e.target.value })}
            />
          </label>
          <label>
            网络重试次数
            <input
              type="number"
              min={0}
              max={3}
              value={m.retries ?? 2}
              onChange={(e) => edit({ ...m, retries: +e.target.value })}
            />
          </label>
        </div>
        <Button disabled={!!busy} onClick={() => inspect(false)}>
          探测函数和 JSON（2 次请求）
        </Button>
      </details>
      {msg && <p>{msg}</p>}
      <Button disabled={!!busy} onClick={() => inspect(true)}>
        获取模型列表
      </Button>
      <div className="actions">
        <Button disabled={!!busy} onClick={() => send(true)}>
          测试连接
        </Button>
        <Button disabled={!!busy} variant="default" onClick={() => send(false)}>
          保存配置
        </Button>
      </div>
    </Modal>
  )
}
const states: Record<string, string> = {
  approval: '待确认',
  waiting: '待执行',
  cancelled: '已取消',
  running: '运行中',
  paused: '已暂停',
  done: '已完成',
  failed: '失败',
}
const suggestions = [
  ['制定分析计划', '请帮我制定数据分析计划，并说明需要准备哪些字段。'],
  ['检查缺失值和重复项', '请检查数据中的缺失值和重复项。'],
  ['概览数据与字段', '请概览当前数据集的字段和记录数量。'],
]
const modes = ['Agent', 'Ask', 'Plan']
export function Agent() {
  const {
    dialog: modal,
    pid,
    ws,
    filters: tableFilters,
    search: tableSearch,
    selection,
    editor,
  } = useStore()
  const chart = editor?.config as { filters?: Filter[]; search?: string } | undefined
  const linked = tableFilters.length > 0 || !!tableSearch
  const filters = linked ? tableFilters : (chart?.filters ?? [])
  const search = linked ? tableSearch : (chart?.search ?? '')
  const d = dataset()
  const sources = useSources((s) => s.items)
  const suggestion = useStore((s) => s.assistantPrompt)
  useEffect(() => {
    if (!suggestion) return
    choose('Agent')
    edit(suggestion)
    useStore.setState({ assistantPrompt: undefined })
    input.current?.focus()
  }, [suggestion])
  const [model, config] = useState<Model>()
  const [mode, choose] = useState('Agent')
  const [text, edit] = useState('')
  const [refs, reference] = useState<string[]>([])
  const [earlier, retain] = useState<Task[]>([])
  const [task, show] = useState<Task>()
  const [history, list] = useState<Task[]>([])
  const [showHistory, historyView] = useState(false)
  const [progress, step] = useState('')
  const [draft, stream] = useState('')
  const [plan, revise] = useState('')
  const [filtered, scope] = useState(true)
  const [offline, setOffline] = useState(false)
  const [running, busy] = useState(false)
  const abort = useRef<AbortController | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const activeFilter = !!(filters.length || search) && filtered
  useEffect(() => {
    if (!modal) request<Model>('/model').then(config).catch(fail)
  }, [modal])
  useEffect(() => {
    clear()
    list([])
    if (pid)
      request<Task[]>('/tasks/' + pid + '?compact=true')
        .then((rows) => {
          if (get().pid !== pid) return
          list(rows)
          const saved = rows.find(
            (t) =>
              (t.dataset || undefined) === get().tabs.find((v) => v.key === get().active)?.did &&
              ['approval', 'waiting', 'paused'].includes(t.state),
          )
          if (saved) {
            show(saved)
            revise(saved.body.result?.text ?? '')
          }
        })
        .catch(fail)
    return () => abort.current?.abort()
  }, [pid])
  useEffect(() => {
    if (
      scroll.current &&
      follow.current &&
      (running || task?.state === 'done' || task?.state === 'approval')
    )
      scroll.current.scrollTop = scroll.current.scrollHeight
  }, [draft, progress, task?.state])
  useEffect(() => {
    const reset = () => {
      clear()
      list([])
    }
    window.addEventListener('aether-history-cleared', reset)
    return () => window.removeEventListener('aether-history-cleared', reset)
  }, [])
  function clear() {
    abort.current?.abort()
    abort.current = null
    busy(false)
    retain([])
    show(undefined)
    edit('')
    reference([])
    historyView(false)
    stream('')
    step('')
    revise('')
  }
  function insert(t: string, id?: string) {
    edit(t)
    input.current?.focus()
    if (id) reference([...new Set([...refs, id])])
  }
  async function send(resume = false, retry = false, decision?: 'accept' | 'reject', skip = false) {
    const local = resume ? task?.body.request.local : offline || !model?.ready
    if (running || !pid) return
    if (local && !d && !resume) {
      dialog('model')
      return
    }
    const controller = new AbortController()
    abort.current = controller
    const prompt = retry || resume ? task?.body.request.prompt : text.trim()
    if (!prompt) return
    const data = {
      thread: task?.thread,
      prompt,
      local,
      decision,
      skip,
      supplement: resume ? text.trim().slice(0, 1500) : '',
      current: current().rid,
      source:
        sources.find((s) => refs.includes(s.id) || prompt.includes('@' + s.name))?.id ??
        get().editor?.source,
      editor: get().editor,
      mode: resume ? 'Agent' : mode,
      version: resume ? task!.version : (d?.version ?? 0),
      whole: !filtered && !!(filters.length || search),
      filters: activeFilter ? filters : [],
      search: activeFilter ? search : '',
      field: selection?.field,
      row: selection?.row,
      refs,
      resume: resume ? task!.id : undefined,
      plan: resume && task?.state === 'waiting' ? plan : undefined,
    }
    const next: Task = {
      id: '',
      state: 'running',
      dataset: resume ? task!.dataset : (d?.id ?? ''),
      thread: task?.thread,
      version: resume ? task!.version : (d?.version ?? 0),
      body: { request: data, steps: [], outputs: resume ? [...(task?.body.outputs ?? [])] : [] },
    }
    if (!resume && task?.id) retain((old) => [...old, task])
    reference([])
    historyView(false)
    show(next)
    stream('')
    follow.current = true
    busy(true)
    edit('')
    step('正在读取上下文…')
    try {
      const res = await fetch(
        (resume ? task?.dataset : d?.id)
          ? '/api/data/' + (resume ? task?.dataset : d?.id) + '/chat'
          : '/api/projects/' + pid + '/chat',
        {
          method: 'POST',
          body: JSON.stringify(data),
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
        },
      )
      if (!res.ok) throw Error((await res.json()).detail ?? '模型连接失败')
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
      let buf = ''
      while (true) {
        const part = await reader.read()
        if (part.done) break
        buf += part.value
        const chunks = buf.split('\n\n')
        buf = chunks.pop()!
        for (const chunk of chunks) {
          if (!chunk.startsWith('data: ')) continue
          const e = JSON.parse(chunk.slice(6))
          if (e.event === 'start') {
            next.id = e.id
            next.thread = e.thread
            next.body.steps = e.steps ?? []
            show({ ...next })
          }
          if (e.event === 'paused') {
            next.state = 'paused'
            show({ ...next })
            log('已保存进度，任务已暂停')
          }
          if (e.event === 'delta') stream((old) => old + e.text)
          if (e.event === 'step') {
            step(e.text)
            stream('')
            if (e.plan?.length) next.body.plan = e.plan
            next.body.tokens = e.tokens
            show({ ...next })
            if (!next.body.steps.includes(e.text)) next.body.steps.push(e.text)
            log('Agent · ' + e.text)
          }
          if (e.event === 'error') throw Error(e.text)
          if (e.event === 'output') {
            next.body.outputs!.push(e.result)
            if (e.result.dataset) next.dataset = e.result.dataset
            if (e.result.dataset || e.version !== next.version || e.result.resource || e.result.decision)
              await refresh()
            next.version = e.version
            if (get().pid !== pid) return
            const resource = get().ws.resources.find((r) => r.id === e.result.resource)
            if (resource && !e.result.more) {
              const key = resource.kind + ':' + resource.id
              if (!get().drafts[key]) {
                open(
                  resource.kind,
                  get().ws.datasets.find((x) => x.id === resource.dataset),
                  resource.id,
                  resource.name,
                )
                reloadTab(key, resource.name)
              } else log('保留了当前草稿，Agent 版本已写入资源历史', false, true)
            }
            show({ ...next })
          }
          if (e.event === 'result') {
            next.body.pending = e.pending
            next.body.tokens = e.tokens
            next.body.result = e.result
            next.state = e.state ?? 'done'
            if (next.state === 'done' && !e.result.resource) {
              const last = next.body.outputs
                ?.slice()
                .reverse()
                .find((o) => o.resource && ['chart', 'report'].includes(o.kind ?? ''))
              if (last) openOutput(last)
            }
            revise(e.result.text)
            show({ ...next })
          }
        }
      }
    } catch (e) {
      next.body.error = controller.signal.aborted ? '任务已暂停' : (e as Error).message
      next.state = controller.signal.aborted ? 'paused' : 'failed'
      if (abort.current === controller) show({ ...next })
      log(next.body.error, true)
    } finally {
      if (abort.current === controller) {
        busy(false)
        step('')
        stream('')
        request<Task[]>('/tasks/' + pid + '?compact=true')
          .then((rows) => {
            if (get().pid !== pid) return
            list(rows)
            const saved = rows.find((t) => t.id === next.id)
            if (saved?.body.steps && controller === abort.current) show(saved)
          })
          .catch(fail)
      }
    }
  }
  const r = task?.body.result
  const pending = task?.body.pending
  const ready =
    !task?.dataset || ws.datasets.some((v) => v.id === task.dataset && v.version === task.version)
  function openOutput(o: Reply) {
    const workspace = get().ws
    const res = workspace.resources.find((v) => v.id === o.resource)
    if (res)
      open(
        res.kind,
        workspace.datasets.find((x) => x.id === res.dataset),
        res.id,
        res.name,
      )
    else log('资源已移除', true)
  }
  const references = [
    ...sources.filter((s) => s.connected).map((s) => ({ id: s.id, label: s.name })),
    ...(d ? Object.keys(d.fields).map((field) => ({ label: field, id: '' })) : []),
    ...ws.datasets.filter((x) => x.project === pid).map((x) => ({ label: x.name, id: x.id })),
    ...ws.resources.filter((x) => x.project === pid).map((x) => ({ label: x.name, id: x.id })),
    ...history
      .filter((t) => t.state === 'done')
      .map((t) => ({ label: '结果 · ' + t.body.request.prompt.slice(0, 16), id: t.id })),
  ]
  return (
    <>
      <div className="pane-title">
        <Sparkles className="accent" />
        Agent
        <div className="grow" />
        <Icon title="新对话" disabled={running} onClick={clear}>
          <Plus />
        </Icon>
        <Icon title="历史任务" disabled={running} onClick={() => historyView(!showHistory)}>
          <History />
        </Icon>
        <Icon title="收起 Agent" onClick={() => panel('right')}>
          <PanelRightClose />
        </Icon>
      </div>
      <div
        className="agent-scroll fill"
        ref={scroll}
        onScroll={(e) => {
          const el = e.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 70
        }}
      >
        {showHistory ? (
          <Threads
            pid={pid}
            states={states}
            removed={() => {
              clear()
              historyView(true)
              list([])
            }}
            select={(turns) => {
              const t = turns.at(-1)
              if (!t) return
              const source = ws.datasets.find((x) => x.id === t.dataset)
              if (source && source.id !== d?.id) open('table', source)
              if (!source && d) open('home')
              retain(turns.slice(0, -1))
              show(t)
              choose(t.body.request.mode)
              historyView(false)
              revise(t.body.result?.text ?? '')
            }}
          />
        ) : !task ? (
          <div className="agent-intro">
            <div className="spark">
              <Sparkles />
            </div>
            <h2>你好，我是 Aether</h2>
            <p>
              我可以帮你理解数据、编写查询，
              <br />
              绘制图表或制定分析计划。
            </p>
            <div className="suggestions">
              {suggestions.map(([label, prompt], i) => {
                const I = [Table2, WandSparkles, ChartNoAxesCombined][i]
                return (
                  <button key={label} onClick={() => insert(prompt)}>
                    <I />
                    {label}
                    <ArrowUpRight />
                  </button>
                )
              })}
            </div>
          </div>
        ) : (
          <div className="conversation">
            {earlier.length >= 19 && task.thread && (
              <Button
                onClick={() =>
                  run(async () => {
                    const older = await request<Task[]>(
                      '/threads/' + pid + '/' + task.thread + '?offset=' + (earlier.length + 1),
                    )
                    if (older.length) retain([...older, ...earlier])
                    else log('已到会话开头', false, true)
                  })
                }
              >
                更早消息
              </Button>
            )}
            {earlier.map((turn) => (
              <section key={turn.id}>
                <div className="prompt">{turn.body.request.prompt}</div>
                <Button
                  variant="ghost"
                  disabled={running}
                  onClick={() => insert(turn.body.request.prompt)}
                >
                  编辑提问
                </Button>
                <ReplyText text={turn.body.result?.text || turn.body.error || states[turn.state]} />
                <p>{turn.body.result?.summary}</p>
                {turn.body.outputs?.map(
                  (o) =>
                    o.resource && (
                      <Button key={o.resource} onClick={() => openOutput(o)}>
                        {o.name}
                      </Button>
                    ),
                )}
              </section>
            ))}
            <div className="prompt">{task.body.request.prompt}</div>
            <small>
              {task.body.request.mode} ·{' '}
              {task.dataset
                ? 'v' +
                  task.version +
                  (task.body.request.filters?.length || task.body.request.search
                    ? ' · 筛选结果'
                    : ' · 全表')
                : '项目对话'}
              {!running && (
                <Button variant="ghost" onClick={() => insert(task.body.request.prompt)}>
                  编辑提问
                </Button>
              )}
            </small>
            {!!task.body.plan?.length && (
              <ol className="plan">
                {task.body.plan.map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ol>
            )}
            {!!task.body.tokens && <small> · {task.body.tokens.toLocaleString()} tokens</small>}
            {task.body.outputs?.map((o, i) =>
              o.tool === 'plan' ||
              (!running && !pending && i === task.body.outputs!.length - 1) ? null : (
                <div className="tool-record" key={i}>
                  <b>
                    {(
                      {
                        sql: 'SQL',
                        clean: '清洗',
                        profile: '质量检查',
                        python: '样本',
                        chart: '图表',
                        report: '报告',
                        verify: '核验',
                      } as Record<string, string>
                    )[o.tool] ?? o.tool}
                  </b>{' '}
                  {o.summary ?? o.text}
                  <ResultMenu object={o.object} />
                  {o.duration != null && (
                    <small>
                      {' '}
                      · {o.duration}s {o.tokens ? ' · ' + o.tokens + ' tokens' : ''}{' '}
                      {o.retries ? ' · 修复 ' + o.retries + ' 次' : ''}
                    </small>
                  )}
                  {!!o.metadata && (
                    <details>
                      <summary>数据库结构</summary>
                      <pre>{JSON.stringify(o.metadata, null, 2)}</pre>
                    </details>
                  )}
                  {o.resource && <Button onClick={() => openOutput(o)}>{o.name}</Button>}
                  {o.data && (
                    <details>
                      <summary>复核查询</summary>
                      <pre>{o.data.sql}</pre>
                      {!o.source && (
                        <Button
                          onClick={() => {
                            const source = get().ws.datasets.find((x) => x.id === o.input)
                            if (source)
                              open('query', source, undefined, o.object?.name || '分析查询', {
                                code: o.data!.sql,
                                version: o.inputVersion,
                              })
                          }}
                        >
                          编辑并保存查询
                        </Button>
                      )}
                      <Table rows={o.data.rows.slice(0, 10)} />
                    </details>
                  )}
                </div>
              ),
            )}
            {progress && (
              <p className="row">
                <LoaderCircle className="spin" />
                {progress}
              </p>
            )}
            {draft && (
              <>
                <p>{draft.match(/"text"\s*:\s*"([^"]*)/)?.[1] ?? '正在生成操作方案…'}</p>
                <details>
                  <summary>模型输出</summary>
                  <pre>{draft}</pre>
                </details>
              </>
            )}
            {!!task.body.steps.length && (
              <details>
                <summary>操作记录 · {task.body.steps.length} 条</summary>
                {task.body.steps.map((s, i) => (
                  <div key={i}>{s}</div>
                ))}
              </details>
            )}
            {r && (
              <>
                <ReplyText text={r.text} />
                {!running && task.state === 'done' && (
                  <div className="row">
                    <Button
                      variant="ghost"
                      onClick={() =>
                        run(
                          () =>
                            navigator.clipboard.writeText(
                              [r.text, r.summary].filter(Boolean).join('\n'),
                            ),
                          '已复制回复',
                        )
                      }
                    >
                      复制回复
                    </Button>
                    <Button variant="ghost" onClick={() => send(false, true)}>
                      重新生成
                    </Button>
                  </div>
                )}
                {r.summary && <p>{r.summary}</p>}
                <ResultMenu object={r.object} />
                {!!r.metadata && <pre>{JSON.stringify(r.metadata, null, 2)}</pre>}
                {r.profile && (
                  <Table
                    rows={Object.entries(r.profile.missing).map(([字段, 缺失值]) => ({ 字段, 缺失值 }))}
                  />
                )}
                {pending && (
                  <>
                    {pending.sql && (
                      <>
                        <pre>{pending.sql}</pre>
                        {pending.type === 'sql' && (
                          <Changes
                            result={pending as unknown as React.ComponentProps<typeof Changes>['result']}
                          />
                        )}
                      </>
                    )}
                    {pending.type === 'edit' && (
                      <>
                        <b>将替换 {pending.name}</b>
                        <pre>{JSON.stringify(pending.body, null, 2)}</pre>
                      </>
                    )}
                    {pending.sample && <Table rows={pending.sample} />}
                    {r.rule && <pre>{JSON.stringify(r.rule, null, 2)}</pre>}
                    <div className="row">
                      <Button disabled={!ready || running} onClick={() => send(true, false, 'reject')}>
                        拒绝本步
                      </Button>
                      <Button
                        disabled={!ready || running}
                        variant="default"
                        onClick={() => send(true, false, 'accept')}
                      >
                        确认并继续
                      </Button>
                    </div>
                  </>
                )}
                {r.tool === 'plan' && task.state === 'waiting' && (
                  <>
                    <textarea value={plan} onChange={(e) => revise(e.target.value)} rows={6} />
                    <Button
                      variant="default"
                      disabled={!plan.trim() || !ready}
                      onClick={() => send(true)}
                    >
                      确认执行
                    </Button>
                  </>
                )}
                {r.script && (
                  <>
                    <p>
                      Python · 使用 {r.script.used} / {r.script.total} 行
                    </p>
                    <pre>
                      {r.script.output}
                      {r.script.error}
                    </pre>
                    <Button
                      onClick={() =>
                        open(
                          'analysis',
                          ws.datasets.find((x) => x.id === task.dataset),
                          undefined,
                          'Agent 分析',
                          { code: r.code, version: task.version },
                        )
                      }
                    >
                      编辑 Python
                    </Button>
                  </>
                )}
                {r.resource && (
                  <Button onClick={() => openOutput(r)}>
                    {r.kind === 'chart'
                      ? '打开图表'
                      : r.kind === 'report'
                        ? '打开报告'
                        : r.kind === 'query'
                          ? '打开查询'
                          : '打开分析'}
                  </Button>
                )}
                {r.data && (
                  <>
                    <Table rows={r.data.rows.slice(0, 20)} />
                    <details>
                      <summary>查看 SQL 和口径</summary>
                      <pre>{r.data.sql}</pre>
                    </details>
                    {r.source ? (
                      <Button
                        onClick={() => {
                          const s = sources.find((x) => x.id === r.source)
                          if (s) openLive(s, r.data!.sql ?? '')
                        }}
                      >
                        编辑数据库查询
                      </Button>
                    ) : (
                      <Button
                        onClick={() =>
                          open(
                            'query',
                            ws.datasets.find((x) => x.id === task.dataset),
                            undefined,
                            'Agent 查询',
                            {
                              code: r.data!.sql,
                              version: task.version,
                              filters: task.body.request.filters,
                              search: task.body.request.search,
                            },
                          )
                        }
                      >
                        编辑查询
                      </Button>
                    )}
                  </>
                )}
              </>
            )}
            {!running && ['paused', 'approval', 'waiting', 'failed'].includes(task.state) && (
              <div className="row">
                {(task.state === 'paused' || task.state === 'failed') && !pending && (
                  <>
                    <Button disabled={!ready} onClick={() => send(true)}>
                      继续任务
                    </Button>
                    {task.state === 'failed' && (
                      <Button disabled={!ready} onClick={() => send(true, false, undefined, true)}>
                        跳过非关键步骤
                      </Button>
                    )}
                  </>
                )}
                <Button
                  onClick={() =>
                    run(async () => {
                      await request('/tasks/' + task.id + '/cancel', {})
                      clear()
                      list(await request('/tasks/' + pid))
                    })
                  }
                >
                  取消任务
                </Button>
              </div>
            )}
            {!ready && !running && task.state !== 'done' && (
              <small>请打开任务对应数据版本后继续。</small>
            )}
            {task.body.error && (
              <>
                <p className="err">{task.body.error}</p>
                <Button
                  disabled={!ready || !!pending}
                  onClick={() => (task.id ? send(true) : send(false, true))}
                >
                  <RefreshCw />
                  重试
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      <div className="agent-foot">
        <div className="runner-switch">
          {model?.ready ? (
            <button onClick={() => setOffline(!offline)}>
              {offline ? '切换到模型' : '切换到本地规则'}
            </button>
          ) : (
            <span>当前使用本地规则 · 未连接大模型</span>
          )}
        </div>
        {!model?.ready && (
          <button className="setup-model" onClick={() => dialog('model')}>
            <Settings2 />
            连接大模型
            <ArrowRight />
          </button>
        )}
        <div className="composer">
          {!d && (
            <small>
              {sources.find((s) => s.id === editor?.source)?.name ??
                ws.projects.find((p) => p.id === pid)?.name}{' '}
              · 项目上下文
            </small>
          )}
          {d && current().kind === 'query' && model?.ready && !model.share && (
            <button className="privacy-note" onClick={() => dialog('model')}>
              未共享代码 · 在模型设置中授权解释或修复
            </button>
          )}
          {d && (
            <div className="row context">
              <span>
                <Table2 />
                {d.name} · v{d.version}
              </span>
              {filters.length || search ? (
                <button onClick={() => scope(!filtered)}>{filtered ? '筛选结果' : '全表'} ▾</button>
              ) : (
                <small>全表</small>
              )}
            </div>
          )}
          {text.endsWith('@') && references.length > 0 && (
            <div className="mentions">
              {references.map((r, i) => (
                <button key={i} onClick={() => insert(text + r.label + ' ', r.id)}>
                  {r.label}
                </button>
              ))}
            </div>
          )}
          <textarea
            ref={input}
            rows={3}
            maxLength={6000}
            aria-label="发送消息"
            value={text}
            onChange={(e) => edit(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                if (!running) void send(!!task && ['paused', 'failed'].includes(task.state) && !!task.id)
              }
            }}
            placeholder={
              running
                ? '可输入补充要求，暂停后继续'
                : task && ['paused', 'failed'].includes(task.state)
                  ? '补充要求并继续任务'
                  : d
                    ? '输入问题，@ 引用项目资源'
                    : '向项目助手提问，@ 引用资源'
            }
          />
          <div className="row">
            <Menu
              trigger={
                <Button variant="ghost">
                  <Workflow />
                  {mode}
                  <ChevronDown />
                </Button>
              }
              items={modes.map((m, i) => [
                m + ' · ' + ['执行分析', '只读问答', '先做计划'][i],
                () => choose(m),
              ])}
            />
            <button className="model-name" onClick={() => dialog('model')}>
              {model?.ready ? (offline ? '本地规则' : model.model) : '选择模型'}
              <ChevronDown />
            </button>
            <div className="grow" />
            <Menu
              align="end"
              trigger={
                <Icon title="引用上下文">
                  <AtSign />
                </Icon>
              }
              items={
                references.length
                  ? references.map((r) => [r.label, () => insert(text + '@' + r.label + ' ', r.id)])
                  : [['暂无可引用资源', () => {}, true]]
              }
            />
            {running ? (
              <Icon
                className="send"
                title="暂停任务"
                disabled={!task?.id}
                onClick={() =>
                  run(async () => {
                    step('正在保存进度…')
                    await request('/tasks/' + task?.id + '/pause', {})
                  })
                }
              >
                <Pause />
              </Icon>
            ) : (
              <Icon
                className="send"
                title="发送"
                disabled={!text.trim() || !pid}
                onClick={() => send(!!task && ['paused', 'failed'].includes(task.state) && !!task.id)}
              >
                <ArrowUp />
              </Icon>
            )}
          </div>
        </div>
      </div>
    </>
  )
}
