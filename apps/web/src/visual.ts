import { preferences } from './Export'
import * as echarts from 'echarts'
import type { Filter } from '@aether/api-client'
export type Kind = {
  id: string
  label: string
  engine: string
  raw: boolean
  third: boolean
  numeric: boolean
  group: boolean
  rank: boolean
}
export type Config = {
  kind: string
  x: string
  y: string
  agg: string
  group: string
  z: string
  title: string
  color: string
  theme: string
  filters: Filter[]
  search: string
  reference?: number
  annotation: string
  top?: number
  labels: boolean
  engine?: string
}
export type Point = { dim: string; metric: string; grp?: string; zval?: string }
export type Result = {
  points: Point[]
  sql: string
  total: number
  sampled: boolean
  metrics: { n: string; valid: string; total: string; mean?: string }
  config: Config
  version: number
}
export const palettes: Record<string, string[]> = {
  ocean: ['#2274df', '#19ad9f', '#ee9951', '#5665b7', '#ef7478', '#59accf', '#76ba74'],
  forest: ['#108573', '#70b791', '#ecae50', '#399ab6', '#8a8867', '#447564'],
  sunset: ['#dd6748', '#e5a240', '#457fb5', '#3a9996', '#c45467', '#8261a4'],
  ink: ['#49627d', '#88a5bc', '#469f96', '#bd8756', '#7f83ae', '#bb7085'],
}
export type Visual = { image: (fmt: 'png' | 'svg') => Promise<string>; dispose: () => void }
type Select = (filters: Filter[]) => void
const num = (v: unknown) => Number(v).toLocaleString('zh-CN', { maximumFractionDigits: 2 })
const unit = (x: number) =>
  Math.abs(x) >= 1e8 ? num(x / 1e8) + '亿' : Math.abs(x) >= 1e4 ? num(x / 10000) + '万' : num(x)
const unique = (a: string[]) => [...new Set(a)]
const eq = (field: string, value: string): Filter => ({ field, op: 'equals', value })

export function options(data: Result, dark: boolean) {
  const cfg = data.config,
    k = cfg.kind,
    pts = data.points
  const ink = dark ? '#dce5f0' : '#314459',
    muted = dark ? '#9eafc6' : '#697c91',
    bg = dark ? '#161f2e' : '#fff'
  const palette = [...(palettes[cfg.theme] ?? palettes.ocean)]
  palette[0] = cfg.color
  const dim = pts.map((p) => p.dim),
    v = pts.map((p) => Number(p.metric)),
    z = pts.map((p) => Number(p.zval))
  const min = Math.min(...v),
    max = Math.max(...v)
  const items = pts.map((p, i) => ({ name: p.dim, value: v[i] }))
  const horiz = k === 'horizontal',
    scatter = ['scatter', 'effect', 'bubble'].includes(k)
  const axisLabel = { color: muted, hideOverlap: true, overflow: 'truncate', width: 105 }
  const grid = { top: 88, left: 20, right: 36, bottom: dim.length > 20 ? 58 : 24, containLabel: true }
  const cat = {
    type: 'category',
    data: dim,
    axisLabel,
    axisTick: { show: false },
    axisLine: { lineStyle: { color: muted + '45' } },
  }
  const value = {
    type: 'value',
    axisLabel: { ...axisLabel, formatter: unit },
    splitLine: { lineStyle: { color: muted + '26', type: 'dashed' } },
  }
  const label = {
    show: cfg.labels && dim.length <= 18,
    position: horiz ? 'right' : 'top',
    formatter: (p: { value: number }) => unit(p.value),
    color: ink,
    fontWeight: 500,
  }
  const gradient = (c: string) =>
    new echarts.graphic.LinearGradient(0, 0, horiz ? 1 : 0, horiz ? 0 : 1, [
      { offset: 0, color: c },
      { offset: 1, color: c + 'b0' },
    ])
  const bar = {
    type: 'bar',
    name: cfg.y,
    barMaxWidth: 58,
    label,
    itemStyle: { borderRadius: horiz ? [0, 5, 5, 0] : [5, 5, 0, 0], color: gradient(cfg.color) },
    data: v,
  }
  const line = {
    type: 'line',
    name: cfg.y,
    symbol: 'circle',
    symbolSize: 6,
    showSymbol: v.length < 70,
    lineStyle: { width: 2.6 },
    label,
    data: v,
  }
  const common = {
    animation: !matchMedia('(prefers-reduced-motion: reduce)').matches,
    animationDuration: 420,
    animationEasing: 'cubicOut',
    backgroundColor: bg,
    color: palette,
    textStyle: { color: ink, fontFamily: 'Segoe UI, Microsoft YaHei UI, sans-serif' },
    title: {
      text: cfg.title,
      subtext: cfg.annotation || cfg.x + '   /   ' + cfg.y,
      top: 10,
      left: 14,
      textStyle: { fontSize: 16, color: ink },
      subtextStyle: { fontSize: 11, color: muted },
    },
    tooltip: {
      renderMode: 'richText',
      confine: true,
      backgroundColor: bg,
      textStyle: { color: ink },
      borderColor: muted + '55',
    },
  }
  const legend = {
    type: 'scroll',
    top: 58,
    left: 14,
    right: 18,
    textStyle: { color: muted },
    itemWidth: 12,
    itemHeight: 8,
  }
  const measure = { ...value, min: scatter ? 'dataMin' : undefined }
  // ECharts option shapes are discriminated by several independently chosen controls.
  const opt: any = {
    ...common,
    grid,
    xAxis: horiz ? value : scatter ? measure : cat,
    yAxis: horiz ? { ...cat, inverse: true } : value,
    series: [bar],
    tooltip: {
      ...common.tooltip,
      trigger: scatter ? 'item' : 'axis',
      axisPointer: { type: k === 'bar' || horiz ? 'shadow' : 'line' },
    },
    dataZoom: [
      {
        type: 'inside',
        ...(horiz ? { yAxisIndex: 0 } : {}),
        zoomOnMouseWheel: 'ctrl',
        moveOnMouseMove: 'shift',
      },
      ...(dim.length > 20
        ? [
            {
              type: 'slider',
              bottom: 10,
              height: 15,
              ...(horiz ? { yAxisIndex: 0 } : {}),
              showDetail: false,
            },
          ]
        : []),
    ],
  }
  const vm = {
    min,
    max: max === min ? max + 1 : max,
    show: false,
    inRange: { color: [dark ? '#233953' : '#e4f0fe', cfg.color] },
  }
  if (['line', 'smooth', 'step', 'area'].includes(k))
    opt.series = [
      {
        ...line,
        smooth: k === 'smooth',
        step: k === 'step' ? 'middle' : undefined,
        areaStyle: k === 'area' ? { color: gradient(cfg.color), opacity: 0.25 } : undefined,
      },
    ]
  if (scatter) {
    const scale = Math.max(...z.map(Math.abs), 1)
    opt.series = [
      {
        name: cfg.y,
        type: k === 'effect' ? 'effectScatter' : 'scatter',
        showEffectOn: 'emphasis',
        itemStyle: { opacity: 0.72 },
        symbolSize: (a: number[]) => (k === 'bubble' ? 6 + 32 * Math.sqrt(Math.abs(a[2]) / scale) : 8),
        data: v.map((n, i) => [Number(dim[i]), n, ...(k === 'bubble' ? [z[i]] : [])]),
      },
    ]
    opt.brush = { toolbox: ['rect', 'clear'], xAxisIndex: 0, yAxisIndex: 0 }
    opt.toolbox = {
      right: 12,
      top: 12,
      feature: { brush: { type: ['rect', 'clear'], title: { rect: '框选记录', clear: '清除选区' } } },
    }
  }
  if (k === 'combo' || k === 'dual' || k === 'pareto') {
    let total = 0
    const sum = v.reduce((a, b) => a + b, 0)
    opt.series = [
      bar,
      {
        ...line,
        label: { show: false },
        name: k === 'pareto' ? '累计占比' : cfg.z,
        data: k === 'pareto' ? v.map((n) => (100 * (total += n)) / sum) : z,
        yAxisIndex: k === 'combo' ? 0 : 1,
        itemStyle: { color: palette[2] },
      },
    ]
    if (k !== 'combo')
      opt.yAxis = [
        value,
        {
          ...value,
          splitLine: { show: false },
          ...(k === 'pareto' ? { min: 0, max: 100, axisLabel: { formatter: '{value}%' } } : {}),
        },
      ]
    opt.legend = legend
  }
  if (k === 'lollipop')
    opt.series = [
      { ...bar, barWidth: 3 },
      { ...line, type: 'scatter', symbolSize: 12, label: { show: false } },
    ]
  if (k === 'waterfall') {
    let running = 0
    const offsets = v.map((n) => {
      const base = running
      running += n
      return Math.min(base, running)
    })
    opt.series = [
      {
        name: '基线',
        type: 'bar',
        stack: 'waterfall',
        silent: true,
        itemStyle: { color: 'transparent' },
        tooltip: { show: false },
        data: offsets,
      },
      {
        ...bar,
        stack: 'waterfall',
        data: v.map((n) => ({
          value: Math.abs(n),
          itemStyle: { color: n < 0 ? '#dc675b' : cfg.color },
          label: { formatter: num(n) },
        })),
      },
    ]
  }
  if (['grouped', 'stacked', 'percent', 'stackarea'].includes(k)) {
    const categories = unique(dim),
      groups = unique(pts.map((p) => p.grp!))
    opt.xAxis = { ...cat, data: categories }
    opt.legend = legend
    if (k === 'percent') opt.yAxis = { ...value, max: 100, axisLabel: { formatter: '{value}%' } }
    opt.series = groups.map((g) => ({
      name: g,
      type: k === 'stackarea' ? 'line' : 'bar',
      barMaxWidth: 52,
      stack: k === 'grouped' ? undefined : 'total',
      areaStyle: k === 'stackarea' ? {} : undefined,
      data: categories.map((d) => {
        const list = pts.filter((p) => p.dim === d),
          val = Number(list.find((p) => p.grp === g)?.metric ?? 0)
        return k === 'percent'
          ? (100 * val) / (list.reduce((a, p) => a + Number(p.metric), 0) || 1)
          : val
      }),
    }))
  }
  if (['heatmap', 'correlation'].includes(k)) {
    const cats = unique(dim),
      rows = unique(pts.map((p) => p.grp!))
    opt.xAxis = { ...cat, data: cats }
    opt.yAxis = { ...cat, data: rows }
    opt.tooltip = common.tooltip
    opt.visualMap =
      k === 'correlation'
        ? { ...vm, min: -1, max: 1, inRange: { color: ['#e8895e', '#eff2f7', cfg.color] } }
        : vm
    opt.series = [
      {
        type: 'heatmap',
        label: { show: v.length <= 60 && cfg.labels, formatter: (p: any) => num(p.value[2]) },
        data: pts.map((p, i) => [cats.indexOf(p.dim), rows.indexOf(p.grp!), v[i]]),
      },
    ]
  }
  if (['pie', 'donut', 'rose'].includes(k))
    return {
      ...common,
      legend,
      series: [
        {
          type: 'pie',
          radius: [k === 'donut' ? '31%' : '0%', '58%'],
          center: ['50%', '59%'],
          roseType: k === 'rose' ? 'radius' : undefined,
          itemStyle: { borderColor: bg, borderWidth: 2, borderRadius: 5 },
          label: { show: cfg.labels, color: ink, formatter: '{b}  {d}%' },
          data: items,
        },
      ],
    }
  if (k === 'funnel')
    return {
      ...common,
      series: [
        {
          type: 'funnel',
          top: 80,
          bottom: 12,
          left: '15%',
          width: '63%',
          gap: 3,
          label: { color: ink },
          data: items,
        },
      ],
    }
  if (k === 'treemap')
    return {
      ...common,
      series: [
        {
          type: 'treemap',
          top: 75,
          bottom: 15,
          width: '94%',
          breadcrumb: { show: false },
          itemStyle: { gapWidth: 3, borderRadius: 5 },
          label: { show: true, formatter: '{b}\n{c}' },
          data: items,
        },
      ],
    }
  if (k === 'sunburst')
    return {
      ...common,
      series: [
        {
          type: k,
          center: ['50%', '60%'],
          radius: ['12%', '69%'],
          data: unique(dim).map((d) => ({
            name: d,
            children: pts.filter((p) => p.dim === d).map((p) => ({ name: p.grp, value: +p.metric })),
          })),
        },
      ],
    }
  if (k === 'radar')
    return {
      ...common,
      radar: {
        center: ['50%', '59%'],
        radius: '55%',
        indicator: dim.map((name) => ({ name, max: max * 1.1 || 1, min: Math.min(min, 0) })),
      },
      series: [{ type: k, data: [{ name: cfg.y, value: v }], areaStyle: { opacity: 0.15 } }],
    }
  if (k === 'sankey' || k === 'graph') {
    const links = pts.map((p) => ({
      source: cfg.x + ' · ' + p.dim,
      target: cfg.group + ' → ' + p.grp,
      value: Number(p.metric),
    }))
    const nodes = unique(links.flatMap((l) => [l.source, l.target])).map((name, i) => ({
      name,
      itemStyle: { color: palette[i % palette.length] },
    }))
    return {
      ...common,
      series: [
        {
          type: k,
          top: 90,
          bottom: 30,
          left: '10%',
          right: '23%',
          nodeGap: 12,
          layout: k === 'graph' ? 'circular' : undefined,
          roam: true,
          symbolSize: 15,
          label: { show: true, color: ink },
          lineStyle: { color: 'source', opacity: 0.32, curveness: 0.38 },
          data: nodes,
          links,
        },
      ],
    }
  }
  if (k === 'parallel')
    return {
      ...common,
      parallel: { top: 95, bottom: 35 },
      parallelAxis: [cfg.x, cfg.y, cfg.z].map((name, dim) => ({ dim, name })),
      series: [
        { type: k, lineStyle: { opacity: 0.4 }, data: pts.map((p, i) => [Number(p.dim), v[i], z[i]]) },
      ],
    }
  if (k === 'calendar')
    return {
      ...common,
      visualMap: vm,
      calendar: {
        top: 90,
        left: 60,
        right: 25,
        range: [dim[0], dim.at(-1)],
        cellSize: ['auto', 24],
        yearLabel: { show: false },
        dayLabel: { nameMap: 'ZH' },
        monthLabel: { nameMap: 'ZH' },
      },
      series: [{ type: 'heatmap', coordinateSystem: 'calendar', data: dim.map((d, i) => [d, v[i]]) }],
    }
  if (k === 'map')
    return {
      ...common,
      visualMap: vm,
      series: [
        {
          type: 'map',
          map: 'world',
          roam: true,
          top: 70,
          emphasis: { label: { color: ink } },
          data: items,
        },
      ],
    }
  if (k === 'polar')
    return {
      ...common,
      angleAxis: cat,
      radiusAxis: value,
      polar: { center: ['50%', '60%'], radius: '58%' },
      series: [{ type: 'bar', coordinateSystem: 'polar', data: v }],
    }
  if (cfg.reference != null)
    opt.series[0].markLine = {
      symbol: 'none',
      silent: true,
      lineStyle: { color: '#e8874b' },
      data: [{ [horiz ? 'xAxis' : 'yAxis']: cfg.reference }],
    }
  if (['bar', 'line', 'horizontal', 'smooth', 'area'].includes(k) && v.length >= 5) {
    const sorted = [...v].sort((a, b) => a - b),
      q1 = sorted[Math.floor(sorted.length * 0.25)],
      q3 = sorted[Math.floor(sorted.length * 0.75)]
    const outliers = v
      .flatMap((n, i) =>
        n > q3 + 1.5 * (q3 - q1) || n < q1 - 1.5 * (q3 - q1)
          ? [{ coord: horiz ? [n, i] : [i, n], value: unit(n) }]
          : [],
      )
      .slice(0, 5)
    if (outliers.length)
      opt.series[0].markPoint = { symbolSize: 44, itemStyle: { color: '#dc6748' }, data: outliers }
  }
  return opt
}

export async function mount(
  el: HTMLDivElement,
  result: Result,
  dark: boolean,
  select: Select,
): Promise<Visual> {
  const cfg = result.config
  if (cfg.kind === 'map' && !echarts.getMap('world')) {
    const [topo, atlas] = await Promise.all([
      import('topojson-client'),
      import('world-atlas/countries-110m.json'),
    ])
    echarts.registerMap('world', topo.feature(atlas.default, atlas.default.objects.countries))
  }
  if (cfg.engine === 'plotly') return (await import('./plotly')).plot(el, result, dark, select)
  const option = options(result, dark)
  const chart = echarts.init(el)
  chart.setOption(option)
  chart.on('click', (e: any) => {
    if (
      cfg.kind === 'correlation' ||
      ['graph', 'sankey', 'sunburst', 'parallel', 'radar'].includes(cfg.kind)
    )
      return
    const p = result.points[e.dataIndex]
    if (!p) return
    const grouped = ['stacked', 'grouped', 'percent', 'stackarea'].includes(cfg.kind)
    const filters = [eq(cfg.x, grouped || cfg.kind === 'map' ? e.name : p.dim)]
    if (grouped) filters.push(eq(cfg.group, e.seriesName))
    else if (p.grp) filters.push(eq(cfg.group, p.grp))
    if (cfg.agg === 'raw') filters.push(eq(cfg.y, p.metric))
    select(filters)
  })
  chart.on('brushEnd', (e: any) => {
    const range = e.areas?.[0]?.coordRange
    if (!range) return select([])
    select(
      [cfg.x, cfg.y].flatMap((field, i) => [
        { field, op: 'greaterThanOrEqual' as const, value: String(range[i][0]) },
        { field, op: 'lessThanOrEqual' as const, value: String(range[i][1]) },
      ]),
    )
  })
  const obs = new ResizeObserver(() => chart.resize())
  obs.observe(el)
  return {
    dispose() {
      obs.disconnect()
      chart.dispose()
    },
    async image(fmt) {
      const { width, scale, background } = preferences()
      const temp = echarts.init(fmt === 'png' ? document.createElement('div') : null, undefined, {
        renderer: fmt === 'svg' ? 'svg' : 'canvas',
        ssr: fmt === 'svg',
        width,
        height: Math.round(width * 0.56),
      })
      try {
        temp.setOption({
          ...options(result, background === 'auto' ? dark : background === 'dark'),
          animation: false,
        })
        return fmt === 'png'
          ? temp.getDataURL({ type: 'png', pixelRatio: scale })
          : 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(temp.renderToSVGString())
      } finally {
        temp.dispose()
      }
    },
  }
}
