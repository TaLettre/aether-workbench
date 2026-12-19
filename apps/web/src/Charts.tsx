import { useEffect, useRef, useState } from 'react'
import {
  Download,
  FileText,
  Eye,
  PenLine,
  Maximize,
  SlidersHorizontal,
  LayoutDashboard,
  Plus,
} from 'lucide-react'
import { request, type Filter } from '@aether/api-client'
import { useBody, Saves, type DocumentProps } from './Resources'
import { Button, Busy, Icon, Menu, useLoad } from './ui'
import { saveFile, preferences } from './Export'
import { open, run, set, useStore } from './store'
import { palettes, type Config, type Result, type Kind, type Visual } from './visual'
import { Plot, Board, staticImage, type Tile } from './Plot'

const aggs: Record<string, string> = {
  sum: '求和',
  avg: '平均值',
  min: '最小值',
  max: '最大值',
  count: '非空计数',
  raw: '原始值',
}
const escape = (s: unknown) =>
  String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
type Figure = { did: string; config: Config; caption: string; origin?: string; sql: string }
function ExtraFigure({
  figure,
  handles,
  index,
}: {
  figure: Figure
  handles: React.MutableRefObject<(Visual | null)[]>
  index: number
}) {
  const [value, show] = useState<Result>()
  const [error, fail] = useState('')
  const visual = useRef<Visual | null>(null)
  useEffect(() => {
    const ctl = new AbortController()
    request<Result>('/data/' + figure.did + '/chart', figure.config, ctl.signal)
      .then(show)
      .catch((e) => {
        if (!ctl.signal.aborted) fail(e.message)
      })
    return () => ctl.abort()
  }, [figure])
  const ref = useRef({
    get current() {
      return visual.current
    },
    set current(v: Visual | null) {
      visual.current = v
      handles.current[index] = v
    },
  })
  return (
    <section className="visual-shell">
      <h3>{figure.caption}</h3>
      {error ? (
        <p className="err">{error}</p>
      ) : value ? (
        <Plot did={figure.did} result={value} select={() => {}} visual={ref.current} />
      ) : (
        <Busy />
      )}
      <details>
        <summary>计算依据</summary>
        <pre>
          {figure.origin}
          {'\\n'}
          {figure.sql}
        </pre>
      </details>
    </section>
  )
}
export default function Charts(props: DocumentProps) {
  const { tab, d, name, rename, version, initial } = props
  const figures = (initial.figures ?? []) as Figure[]
  const handles = useRef<(Visual | null)[]>([])
  const report = tab.kind === 'report'
  const { dark, filters, search } = useStore()
  const { data: types } = useLoad<Kind[]>('/chart-types')
  const columns = Object.keys(d.fields)
  const nums = columns.filter((k) => /INT|DECIMAL|FLOAT|DOUBLE/.test(d.fields[k]))
  const dims = columns.filter((k) => d.fields[k] === 'VARCHAR' && !/编号|单号|代码/.test(k))
  const x = dims[0] ?? columns[0],
    y = nums.find((k) => d.fields[k].includes('DECIMAL')) ?? nums[0] ?? columns[0]
  const [config, edit] = useState<Config>(() => ({
    kind: 'bar',
    x,
    y,
    agg: nums.length ? 'sum' : 'count',
    title: x + '与' + y,
    color: palettes.ocean[0],
    theme: 'ocean',
    labels: true,
    annotation: '',
    group: '',
    z: '',
    filters,
    search,
    ...(initial.config as Config | undefined),
  }))
  const [conclusion, write] = useState(String(initial.conclusion ?? ''))
  const [limit, restrict] = useState(
    String(initial.limit ?? '仅描述当前版本中的统计结果，未控制其他变量，不能推断因果关系。'),
  )
  const [tiles, layout] = useState<Tile[]>((initial.tiles as Tile[]) ?? [])
  const [board, toggleBoard] = useState(!!tiles.length)
  const [preview, toggle] = useState(false)
  const [advanced, expand] = useState(false)
  const [result, show] = useState<Result>()
  const [error, err] = useState('')
  const [selection, pick] = useState<Filter[]>([])
  const [context, menu] = useState(false)
  const container = useRef<HTMLDivElement>(null),
    visual = useRef<Visual | null>(null)
  const type = types?.find((v) => v.id === config.kind)
  const query = JSON.stringify({ ...config, version })
  const body = {
    figures,
    primary: initial.primary,
    config: { ...config, version },
    conclusion,
    limit,
    tiles,
  }
  useBody(props, body)
  useEffect(() => {
    const abort = new AbortController()
    err('')
    show(undefined)
    const id = setTimeout(
      () =>
        request<Result>('/data/' + d.id + '/chart', JSON.parse(query), abort.signal)
          .then((r) => {
            if (!abort.signal.aborted) show(r)
          })
          .catch((e) => {
            if (!abort.signal.aborted) err(e.message)
          }),
      170,
    )
    return () => {
      abort.abort()
      clearTimeout(id)
    }
  }, [query, d.id])
  function update(patch: Partial<Config>) {
    edit({ ...config, ...patch })
    menu(false)
  }
  function changeKind(id: string) {
    const k = types!.find((v) => v.id === id)!
    const nx = k.numeric
      ? (nums[0] ?? x)
      : k.id === 'calendar'
        ? (columns.find((k) => d.fields[k] === 'DATE') ?? x)
        : x
    const ny = k.numeric ? (nums[1] ?? y) : y
    const group = k.group
      ? ['surface', 'contour'].includes(k.id)
        ? (nums[2] ?? nums[0])
        : (dims.find((v) => v !== nx) ?? columns[1])
      : ''
    const z = k.third ? (nums.find((v) => v !== ny && v !== nx) ?? nums[0]) : ''
    update({
      kind: id,
      engine: k.engine,
      x: nx,
      y: ny,
      group,
      z,
      agg: k.raw ? 'raw' : config.agg === 'raw' ? 'sum' : config.agg,
      top: k.rank ? config.top : undefined,
      title: config.title === config.x + '与' + config.y ? nx + '与' + ny : config.title,
    })
  }
  function select(f: Filter[]) {
    pick(f)
    set({ filters: [...config.filters, ...f], search: config.search, selection: { field: f[0]?.field } })
  }
  function drill() {
    open('table', d)
    set({ filters: [...config.filters, ...selection], search: config.search })
  }
  function choose(key: 'x' | 'y' | 'group' | 'z', label: string) {
    return (
      <label
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          const field = e.dataTransfer.getData('text/plain')
          if (columns.includes(field)) update({ [key]: field })
        }}
      >
        {label}
        <select value={config[key]} onChange={(e) => update({ [key]: e.target.value })}>
          {!config[key] && <option value="">选择字段</option>}
          {columns.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
      </label>
    )
  }
  const m = result?.metrics,
    filtered = !!(config.filters?.length || config.search)
  const note = result?.sampled
    ? (type?.rank ? '按指标降序截取' : '按横轴等距抽样') +
      ' ' +
      result.points.length +
      ' / ' +
      result.total +
      ' 个点'
    : '全部 ' + (result?.total ?? 0) + ' 个点'
  const source =
    d.name +
    ' · v' +
    version +
    ' · ' +
    (filtered ? '筛选结果' : '全表') +
    ' · ' +
    aggs[config.agg] +
    ' · ' +
    note
  const summary = m
    ? '记录 ' +
      m.n +
      ' 行，' +
      config.y +
      ' 非空 ' +
      m.valid +
      ' 行，' +
      (config.agg === 'count' ? '计数' : '合计') +
      ' ' +
      m.total +
      (m.mean
        ? '，平均值 ' + Number(m.mean).toLocaleString('zh-CN', { maximumFractionDigits: 3 })
        : '') +
      '。'
    : ''
  const saveAs = (fmt: string) =>
    saveFile(name + '.' + fmt, async () => {
      const prefs = preferences(),
        night = prefs.background === 'auto' ? dark : prefs.background === 'dark'
      if (board) {
        const el = container.current?.querySelector<HTMLElement>('.dashboard')
        if (!el || !tiles.length || el.querySelector('.err,.spin')) throw Error('请等待所有图表完成渲染')
        const { toBlob } = await import('html-to-image')
        const image = await toBlob(el, {
          pixelRatio: prefs.scale,
          backgroundColor: dark ? '#191b24' : '#fff',
          filter: (n) => !n.classList?.contains('handle'),
        })
        if (!image) throw Error('仪表盘图像生成失败')
        return image
      }
      if (!visual.current || !result) throw Error('请等待图表渲染完成')
      const scientific = ['matplotlib', 'seaborn'].includes(type?.engine ?? '')
      if (!report && scientific && fmt === 'pdf')
        return (await fetch(await staticImage(d.id, result, night, 'pdf'))).blob()
      const format = fmt === 'svg' ? 'svg' : 'png'
      const url = scientific
        ? await staticImage(d.id, result, night, format)
        : await visual.current.image(format)
      const extras =
        report && ['pdf', 'docx', 'html', 'md'].includes(fmt)
          ? await Promise.all(
              figures.map(async (f, i) => {
                const handle = handles.current[i]
                if (!handle) throw Error('请等待附图加载完成，并检查所有来源是否可用')
                return { caption: f.caption, image: await handle.image('png') }
              }),
            )
          : []
      const scope =
        limit +
        '\n' +
        source +
        ' · ' +
        config.x +
        ' / ' +
        config.y +
        (config.annotation ? ' · ' + config.annotation : '')
      if (report && (fmt === 'pdf' || fmt === 'docx'))
        return {
          report: {
            name,
            source,
            summary,
            image: url,
            figures: extras,
            conclusion: conclusion || summary,
            limit: scope,
          },
        }
      if (fmt === 'md')
        return new Blob([
          [
            '# ' + name,
            source,
            '## 核心指标',
            summary,
            '![图表](' + url + ')',
            ...extras.map((f) => '![' + f.caption + '](' + f.image + ')'),
            '## 分析结论',
            conclusion || summary,
            '## 统计口径与局限',
            scope,
          ].join('\n\n'),
        ])
      if (fmt === 'html') {
        const html =
          '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; img-src data:; style-src &#39;unsafe-inline&#39;"><title>' +
          escape(name) +
          '</title><style>body{max-width:900px;margin:5% auto;padding:0 5%;font:16px/1.8 system-ui;color:#25273c}img{width:100%}p,pre{white-space:pre-wrap;overflow-wrap:anywhere}small{color:#62667d}</style><h1>' +
          escape(name) +
          '</h1><small>' +
          escape(source) +
          '</small><h2>核心指标</h2><p>' +
          escape(summary) +
          '</p><img alt="分析图表" src="' +
          url +
          '">' +
          extras.map((f) => '<h2>' + escape(f.caption) + '</h2><img src="' + f.image + '">').join('') +
          '<h2>分析结论</h2><p>' +
          escape(conclusion || summary) +
          '</p><h2>局限</h2><p>' +
          escape(limit) +
          '</p><details><summary>复核查询和筛选条件</summary><pre>' +
          escape(result.sql) +
          '\n' +
          escape(JSON.stringify(config)) +
          '</pre></details></html>'
        return new Blob([html], { type: 'text/html;charset=utf-8' })
      }
      if (fmt === 'pdf') {
        const { jsPDF } = await import('jspdf')
        const image = new Image()
        image.src = url
        await image.decode()
        const pdf = new jsPDF({
          compress: true,
          orientation: image.width > image.height ? 'landscape' : 'portrait',
          unit: 'px',
          format: [image.width, image.height],
        })
        pdf.addImage(url, 'PNG', 0, 0, image.width, image.height)
        return pdf.output('blob')
      }
      return (await fetch(url)).blob()
    })
  const full = () =>
    run(async () => {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await container.current?.requestFullscreen()
    })
  return (
    <>
      <div className="toolbar">
        <input
          className="doc-name"
          aria-label="资源名称"
          value={name}
          onChange={(e) => rename(e.target.value)}
        />
        <Saves props={props} body={{ ...body, sql: result?.sql }} disabled={!result} />
        <div className="grow" />
        {report ? (
          <Button onClick={() => toggle(!preview)}>
            {preview ? (
              <>
                <PenLine />
                编辑
              </>
            ) : (
              <>
                <Eye />
                预览
              </>
            )}
          </Button>
        ) : (
          <>
            <Button
              disabled={!result}
              onClick={() => open('report', d, undefined, '分析报告', { ...body, tiles: [], version })}
            >
              <FileText />
              生成报告
            </Button>
            <Button className={board ? 'on' : ''} onClick={() => toggleBoard(!board)}>
              <LayoutDashboard />
              仪表盘
            </Button>
          </>
        )}
        {board ? (
          <Button disabled={!tiles.length} onClick={() => saveAs('png')}>
            导出仪表盘 PNG
          </Button>
        ) : (
          <>
            <Button variant="default" disabled={!result} onClick={() => saveAs(report ? 'html' : 'png')}>
              <Download />
              导出 {report ? 'HTML' : 'PNG'}
            </Button>
            <Menu
              trigger={<Button title="更多导出格式">▾</Button>}
              items={(report ? ['png', 'svg', 'pdf', 'md', 'docx'] : ['png', 'svg', 'pdf']).map((v) => [
                '导出 ' +
                  v.toUpperCase() +
                  (v === 'svg' && type?.engine === 'plotly'
                    ? ' · 部分图层可能是位图'
                    : v === 'pdf' && (!['matplotlib', 'seaborn'].includes(type?.engine ?? '') || report)
                      ? ' · 内嵌高清图片'
                      : ''),
                () => saveAs(v as 'png'),
                !result,
              ])}
            />
          </>
        )}
      </div>
      <div className="content chart-editor">
        {preview ? (
          <h2>{name}</h2>
        ) : (
          <>
            <div className="form-grid spec">
              <label>
                图表类型
                <select value={config.kind} onChange={(e) => changeKind(e.target.value)}>
                  {['echarts', 'plotly', 'matplotlib', 'seaborn'].map((eng) => (
                    <optgroup label={eng} key={eng}>
                      {types
                        ?.filter((t) => t.engine === eng)
                        .map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.label}
                          </option>
                        ))}
                    </optgroup>
                  ))}
                </select>
              </label>
              {choose('x', config.kind === 'map' ? '国家英文名' : '维度 / 横轴')}
              {choose('y', '指标 / 纵轴')}
              {type?.group && choose('group', '分组 / 颜色')}
              {type?.third && choose('z', '第三指标')}
              <label>
                聚合方式
                <select
                  disabled={type?.raw}
                  value={config.agg}
                  onChange={(e) => update({ agg: e.target.value })}
                >
                  {Object.entries(aggs).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="row wrap chart-options">
              <label className="grow">
                <input
                  aria-label="图表标题"
                  value={config.title}
                  onChange={(e) => update({ title: e.target.value })}
                />
              </label>
              <input
                type="color"
                title="主色"
                value={config.color}
                onChange={(e) => update({ color: e.target.value })}
              />
              <Button onClick={() => expand(!advanced)} className={advanced ? 'on' : ''}>
                <SlidersHorizontal />
                样式与字段
              </Button>
              {!!(filtered || filters.length || search) && (
                <Button
                  onClick={() =>
                    update({ filters: filtered ? [] : filters, search: filtered ? '' : search })
                  }
                >
                  {filtered ? '切换全表' : '使用当前筛选'}
                </Button>
              )}
              {board && (
                <Button
                  disabled={!result}
                  onClick={() =>
                    layout([
                      ...tiles,
                      {
                        key: crypto.randomUUID(),
                        config,
                        x: (tiles.length % 2) * 50,
                        y: Math.floor(tiles.length / 2) * 360,
                        w: 50,
                        h: 355,
                      },
                    ])
                  }
                >
                  <Plus />
                  加入仪表盘
                </Button>
              )}
            </div>
            {advanced && (
              <div className="design">
                <small>拖动字段到上方选择框</small>
                <div className="row wrap">
                  {columns.map((c) => (
                    <span draggable key={c} onDragStart={(e) => e.dataTransfer.setData('text/plain', c)}>
                      {c}
                    </span>
                  ))}
                </div>
                <div className="form-grid">
                  <label>
                    配色
                    <select
                      value={config.theme}
                      onChange={(e) =>
                        update({ theme: e.target.value, color: palettes[e.target.value][0] })
                      }
                    >
                      {Object.keys(palettes).map((k, i) => (
                        <option key={k} value={k}>
                          {['海洋', '森林', '日落', '墨色'][i]}
                        </option>
                      ))}
                    </select>
                  </label>
                  {type?.rank && (
                    <label>
                      前 N 项
                      <input
                        type="number"
                        min={1}
                        max={300}
                        value={config.top ?? ''}
                        onChange={(e) => update({ top: +e.target.value || undefined })}
                      />
                    </label>
                  )}
                  {type?.engine !== 'plotly' && (
                    <label>
                      注释
                      <input
                        value={config.annotation}
                        onChange={(e) => update({ annotation: e.target.value })}
                      />
                    </label>
                  )}
                  {[
                    'bar',
                    'line',
                    'smooth',
                    'step',
                    'area',
                    'horizontal',
                    'dual',
                    'combo',
                    'scatter',
                  ].includes(config.kind) && (
                    <label>
                      参考线
                      <input
                        type="number"
                        value={config.reference ?? ''}
                        onChange={(e) =>
                          update({ reference: e.target.value === '' ? undefined : +e.target.value })
                        }
                      />
                    </label>
                  )}
                  {[
                    'bar',
                    'line',
                    'smooth',
                    'step',
                    'area',
                    'horizontal',
                    'pie',
                    'donut',
                    'rose',
                  ].includes(config.kind) && (
                    <label>
                      <input
                        type="checkbox"
                        checked={config.labels}
                        onChange={(e) => update({ labels: e.target.checked })}
                      />{' '}
                      显示数值
                    </label>
                  )}
                </div>
              </div>
            )}
          </>
        )}
        <div
          ref={container}
          className="visual-shell"
          onContextMenu={(e) => {
            e.preventDefault()
            menu(!context)
          }}
        >
          <div className="row meta-line">
            <small>
              {type?.engine} · {source}
            </small>
            <div className="grow" />
            <Icon title="切换全屏" onClick={full}>
              <Maximize />
            </Icon>
          </div>
          {!!selection.length && (
            <div className="row wrap chips">
              <small>{selection.map((f) => f.field + ' ' + f.value).join(' · ')}</small>
              <Button onClick={drill}>查看原始记录</Button>
              <Button onClick={() => select([])}>清除联动</Button>
            </div>
          )}
          {context && (
            <div className="row wrap plot-menu">
              <Button onClick={full}>切换全屏</Button>
              <Button disabled={!selection.length} onClick={drill}>
                查看原始记录
              </Button>
              <Button
                onClick={() => {
                  expand(true)
                  menu(false)
                }}
              >
                配置图表
              </Button>
              <Button onClick={() => menu(false)}>关闭</Button>
            </div>
          )}
          {report && m && (
            <div className="kpis">
              <div>
                <small>记录数</small>
                <strong>{Number(m.n).toLocaleString()}</strong>
              </div>
              <div>
                <small>
                  {config.y} · {config.agg === 'count' ? '非空计数' : '合计'}
                </small>
                <strong title={m.total}>
                  {m.total == null
                    ? '—'
                    : Number(m.total).toLocaleString('zh-CN', {
                        minimumFractionDigits: config.agg === 'count' ? 0 : 2,
                        maximumFractionDigits: 4,
                      })}
                </strong>
              </div>
              <div>
                <small>{m.mean ? '平均值' : '有效记录'}</small>
                <strong>
                  {Number(m.mean ?? m.valid).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}
                </strong>
              </div>
            </div>
          )}
          {board ? (
            tiles.length ? (
              <Board
                tiles={tiles}
                edit={layout}
                version={version}
                did={d.id}
                filters={selection}
                select={select}
              />
            ) : (
              <p>配置一张图后点击「加入仪表盘」。拖动标题移动，拖动右下角缩放。点击分类数据点联动。</p>
            )
          ) : error ? (
            <p className="err">{error}</p>
          ) : !result ? (
            <Busy />
          ) : (
            <Plot did={d.id} result={result} visual={visual} select={select} />
          )}
        </div>
        {report && (
          <>
            {figures.map((figure, i) => (
              <ExtraFigure key={i} figure={figure} handles={handles} index={i} />
            ))}
            <h3>分析结论</h3>
            {preview ? (
              <p>{conclusion || summary}</p>
            ) : (
              <textarea
                rows={figures.length ? 12 : 5}
                value={conclusion}
                placeholder={summary}
                onChange={(e) => write(e.target.value)}
              />
            )}
            <h3>局限</h3>
            {preview ? (
              <p>{limit}</p>
            ) : (
              <textarea rows={2} value={limit} onChange={(e) => restrict(e.target.value)} />
            )}
          </>
        )}
        {result && (
          <details>
            <summary>复核查询和筛选条件</summary>
            <pre>
              {(initial.primary as Figure)?.origin}
              {'\n'}
              {result.sql}
              {'\n'}
              {JSON.stringify({ filters: config.filters, search: config.search })}
            </pre>
          </details>
        )}
      </div>
    </>
  )
}
