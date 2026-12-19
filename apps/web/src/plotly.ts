import { preferences } from './Export'
import src from 'plotly.js-dist-min/plotly.min.js?url'
import type { Result, Visual } from './visual'
import type { Filter } from '@aether/api-client'
let loaded: Promise<any> | undefined
function library() {
  if (!loaded)
    loaded = new Promise((resolve, reject) => {
      const script = document.createElement('script')
      script.src = src
      script.onload = () => resolve((window as any).Plotly)
      script.onerror = () => {
        loaded = undefined
        reject(Error('无法加载本地 Plotly 组件'))
      }
      document.head.appendChild(script)
    })
  return loaded
}
const mean = (a: number[]) => a.reduce((a, b) => a + b, 0) / a.length
export function traces({ points: p, config: c }: Result) {
  const k = c.kind,
    x = p.map((t) => t.dim),
    n = x.map(Number),
    y = p.map((t) => +t.metric),
    z = p.map((t) => Number(t.zval))
  const marker = { color: c.color, size: 6, opacity: 0.72 }
  const base = { x, y, marker, name: c.y }
  if (k === 'histogram') return [{ type: k, x: y, marker }]
  if (k === 'box' || k === 'violin' || k === 'strip')
    return [
      {
        ...base,
        type: k === 'strip' ? 'box' : k,
        boxpoints: k === 'strip' ? 'all' : 'outliers',
        jitter: 0.45,
        pointpos: 0,
        line: { width: k === 'strip' ? 0 : 1.5 },
        fillcolor: k === 'strip' ? 'transparent' : undefined,
        box: { visible: true },
        meanline: { visible: true },
      },
    ]
  if (k === 'density2d') return [{ type: 'histogram2dcontour', x: n, y, colorscale: 'Blues' }]
  if (k === 'matrix')
    return [
      {
        type: 'splom',
        dimensions: [n, y, z].map((values, i) => ({ values, label: [c.x, c.y, c.z][i] })),
        marker: { ...marker, size: 4 },
      },
    ]
  if (k === 'scatter3d' || k === 'line3d')
    return [
      {
        type: 'scatter3d',
        x: n,
        y,
        z,
        mode: k === 'line3d' ? 'lines+markers' : 'markers',
        marker: { ...marker, size: 4, color: z, colorscale: 'Teal' },
      },
    ]
  if (k === 'surface' || k === 'contour') {
    const cols = [...new Set(n)].sort((a, b) => a - b),
      rows = [...new Set(p.map((t) => Number(t.grp)))].sort((a, b) => a - b)
    if (cols.length * rows.length > 60000 || Math.min(cols.length, rows.length) < 2)
      throw Error('请为曲面选择有交叉观测值的两个数值维度，并缩小范围')
    const values = new Map(p.map((t) => [Number(t.dim) + '|' + Number(t.grp), Number(t.metric)]))
    return [
      {
        type: k,
        x: cols,
        y: rows,
        z: rows.map((r) => cols.map((d) => values.get(d + '|' + r) ?? null)),
        colorscale: 'Viridis',
      },
    ]
  }
  if (k === 'error' || k === 'confidence') {
    const cats = [...new Set(x)]
    const lists = cats.map((d) => y.filter((_, i) => x[i] === d))
    if (lists.some((a) => a.length < 2)) throw Error('各组至少需要两条观测值')
    const e = lists.map((a) => {
      const m = mean(a),
        sd = Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / (a.length - 1))
      return k === 'error' ? sd : (1.96 * sd) / Math.sqrt(a.length)
    })
    return [
      {
        ...base,
        x: cats,
        y: lists.map(mean),
        type: k === 'error' ? 'bar' : 'scatter',
        mode: 'markers',
        error_y: { type: 'data', array: e, visible: true },
        name: k === 'error' ? '均值 ± 样本标准差' : '均值的近似 95% 置信区间',
      },
    ]
  }
  if (k === 'residual') {
    const a = mean(n),
      b = mean(y),
      ss = n.reduce((s, v) => s + (v - a) ** 2, 0)
    if (!ss) throw Error('自变量不能为常数')
    const beta = n.reduce((s, v, i) => s + (v - a) * (y[i] - b), 0) / ss
    const fitted = n.map((v) => b + beta * (v - a))
    return [
      {
        ...base,
        type: 'scatter',
        mode: 'markers',
        x: fitted,
        y: y.map((v, i) => v - fitted[i]),
        name: '残差',
      },
    ]
  }
  if (k === 'roc' || k === 'pr') {
    if (!n.every((v) => v === 0 || v === 1) || new Set(n).size !== 2)
      throw Error('将横轴设为同时含 0 和 1 的真实标签，纵轴设为正类预测分数。')
    const sorted = p.slice().sort((a, b) => +b.metric - +a.metric)
    let tp = 0,
      fp = 0
    const pos = n.reduce<number>((s, v) => s + v, 0),
      neg = n.length - pos
    const a = [0],
      b = [k === 'pr' ? 1 : 0]
    sorted.forEach((t, i) => {
      if (+t.dim === 1) tp++
      else fp++
      if (i + 1 < sorted.length && +t.metric === +sorted[i + 1].metric) return
      a.push(k === 'roc' ? fp / neg : tp / pos)
      b.push(k === 'roc' ? tp / pos : tp / (tp + fp))
    })
    return [
      { type: 'scatter', mode: 'lines', line: { color: c.color }, x: a, y: b, name: k.toUpperCase() },
    ]
  }
  throw Error('图表类型无效')
}
export async function plot(
  el: HTMLDivElement,
  result: Result,
  dark: boolean,
  select: (f: Filter[]) => void,
): Promise<Visual> {
  const P = await library(),
    c = result.config
  const bg = dark ? '#161f2e' : 'white',
    ink = dark ? '#dbe6fa' : '#415169'
  const title = (
    {
      roc: ['假阳性率', '真阳性率'],
      pr: ['召回率', '精确率'],
      residual: ['拟合值', '残差'],
      histogram: [c.y, '频数'],
    } as Record<string, string[]>
  )[c.kind] ?? [c.x, c.y]
  const display = await P.newPlot(
    el,
    traces(result),
    {
      title: { text: c.title, x: 0.025 },
      margin: { t: 65, b: 60, l: 72, r: 28 },
      xaxis: { title: { text: title[0] } },
      yaxis: { title: { text: title[1] } },
      paper_bgcolor: bg,
      plot_bgcolor: bg,
      font: { color: ink },
      scene: {
        xaxis: { title: { text: c.x } },
        yaxis: { title: { text: c.group || c.y } },
        zaxis: { title: { text: c.z || c.y } },
      },
    },
    { modeBarButtonsToRemove: ['toImage'], displaylogo: false, responsive: true, scrollZoom: true },
  )
  const observer = new ResizeObserver(() => P.Plots.resize(el))
  observer.observe(el)
  if (['scatter3d', 'line3d', 'violin', 'box', 'strip', 'matrix'].includes(c.kind))
    display.on('plotly_click', (e: any) => {
      const p = result.points[e.points[0].pointNumber]
      if (p)
        select([
          { field: c.x, op: 'equals', value: p.dim },
          { field: c.y, op: 'equals', value: p.metric },
        ])
    })
  return {
    dispose() {
      observer.disconnect()
      P.purge(el)
    },
    image: (fmt) =>
      P.toImage(display, {
        format: fmt,
        width: preferences().width,
        height: Math.round(preferences().width * 0.56),
        scale: fmt === 'png' ? preferences().scale : 1,
      }),
  }
}
