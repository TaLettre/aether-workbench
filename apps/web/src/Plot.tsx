import { useEffect, useRef, useState, type MutableRefObject } from 'react'
import { request, type Filter } from '@aether/api-client'
import { mount, type Config, type Result, type Visual } from './visual'
import { useStore } from './store'
import { Busy } from './ui'

export async function staticImage(
  did: string,
  result: Result,
  dark: boolean,
  fmt: string,
  signal?: AbortSignal,
) {
  const response = await fetch('/api/data/' + did + '/plot?fmt=' + fmt + '&dark=' + dark, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(result.config),
    signal,
  })
  if (!response.ok) throw Error((await response.json()).detail ?? '绘图失败')
  const blob = await response.blob()
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = reject
    reader.readAsDataURL(blob)
  })
}
export function Plot({
  did,
  result,
  visual,
  select,
}: {
  did: string
  result: Result
  visual?: MutableRefObject<Visual | null>
  select: (f: Filter[]) => void
}) {
  const dark = useStore((s) => s.dark)
  const ref = useRef<HTMLDivElement>(null)
  const callback = useRef(select)
  callback.current = select
  const [error, err] = useState('')
  const [loading, load] = useState(true)
  useEffect(() => {
    const abort = new AbortController()
    const outer = ref.current!,
      el = document.createElement('div')
    el.className = 'render-target'
    outer.appendChild(el)
    let live = true,
      handle: Visual | undefined
    err('')
    load(true)
    ;(async () => {
      if (['seaborn', 'matplotlib'].includes(result.config.engine ?? '')) {
        const png = await staticImage(did, result, dark, 'png', abort.signal)
        const img = new Image()
        img.src = png
        img.alt = result.config.title
        el.appendChild(img)
        handle = {
          dispose() {
            img.remove()
          },
          image: async (fmt) => (fmt === 'png' ? png : staticImage(did, result, dark, fmt)),
        }
      } else handle = await mount(el, result, dark, (f) => callback.current(f))
      if (!live) handle.dispose()
      else {
        if (visual) visual.current = handle
        load(false)
      }
    })().catch((e) => {
      if (live) {
        load(false)
        err(e.message)
      }
    })
    return () => {
      live = false
      abort.abort()
      handle?.dispose()
      el.remove()
      if (visual) visual.current = null
    }
  }, [did, result, dark])
  return (
    <div className="plot" ref={ref}>
      {error ? <p className="err">{error}</p> : loading ? <Busy /> : null}
    </div>
  )
}

export type Tile = {
  did?: string
  key: string
  config: Config
  x: number
  y: number
  w: number
  h: number
}
function TilePlot({
  tile,
  version,
  did,
  filters,
  select,
}: {
  tile: Tile
  version: number
  did: string
  filters: Filter[]
  select: (f: Filter[]) => void
}) {
  const [result, show] = useState<Result>()
  const [error, err] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    err('')
    show(undefined)
    request<Result>(
      '/data/' + (tile.did || did) + '/chart',
      {
        ...tile.config,
        version: tile.did ? (tile.config as any).version : version,
        filters: [...tile.config.filters, ...(tile.did && tile.did !== did ? [] : filters)],
      },
      controller.signal,
    )
      .then(show)
      .catch((e) => {
        if (!controller.signal.aborted) err(e.message)
      })
    return () => controller.abort()
  }, [did, version, tile.config, filters])
  return result ? (
    <Plot
      result={result}
      did={tile.did || did}
      select={tile.did && tile.did !== did ? () => {} : select}
    />
  ) : error ? (
    <p className="err">{error}</p>
  ) : (
    <Busy />
  )
}

export function Board({
  tiles,
  edit,
  version,
  did,
  select,
  filters,
}: {
  tiles: Tile[]
  edit: (tiles: Tile[]) => void
  version: number
  did: string
  select: (f: Filter[]) => void
  filters: Filter[]
}) {
  return (
    <div className="dashboard" style={{ height: Math.max(500, ...tiles.map((t) => t.y + t.h + 60)) }}>
      {tiles.map((t) => {
        const drag = (resize: boolean) => (e: React.PointerEvent<HTMLButtonElement>) => {
          const el = e.currentTarget
          const width = el.parentElement!.parentElement!.clientWidth
          el.setPointerCapture(e.pointerId)
          el.onpointermove = (ev) => {
            const dx = ((ev.clientX - e.clientX) / width) * 100,
              dy = ev.clientY - e.clientY
            const next = resize
              ? { w: Math.max(28, Math.min(100 - t.x, t.w + dx)), h: Math.max(260, t.h + dy) }
              : { x: Math.max(0, Math.min(100 - t.w, t.x + dx)), y: Math.max(0, t.y + dy) }
            edit(tiles.map((a) => (a.key === t.key ? { ...t, ...next } : a)))
          }
          el.onlostpointercapture = () => {
            el.onpointermove = null
          }
        }
        return (
          <div
            className="tile"
            key={t.key}
            style={{ left: t.x + '%', top: t.y, width: t.w + '%', height: t.h }}
          >
            <div className="row">
              <button className="grow" title="拖动位置" onPointerDown={drag(false)}>
                ⠿　{t.config.title}
              </button>
              <button title="从仪表盘移除" onClick={() => edit(tiles.filter((a) => a !== t))}>
                ×
              </button>
            </div>
            <TilePlot tile={t} did={did} version={version} select={select} filters={filters} />
            <button className="handle" title="拖动缩放" onPointerDown={drag(true)}>
              ◢
            </button>
          </div>
        )
      })}
    </div>
  )
}
