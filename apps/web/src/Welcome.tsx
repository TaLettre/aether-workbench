import { useSources, openLive } from './Sources'
import { useState } from 'react'
import { request, type Upload, type Dataset } from '@aether/api-client'
import { Database, FileUp, UploadCloud, LoaderCircle } from 'lucide-react'
import { Button, Modal } from './ui'
import { get, switchProject, run, dialog, open, refresh, useStore } from './store'
import { platform } from './platform'
import { types } from './DataView'

function Layers() {
  return (
    <svg className="layers-art" viewBox="0 0 300 190" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="plate" x1="0" x2=".85" y1="0" y2="1">
          <stop stopColor="#aebcff" />
          <stop offset="1" stopColor="#5964e9" />
        </linearGradient>
        <linearGradient id="glass" x1="0" x2=".55" y1="0" y2="1">
          <stop stopColor="#fff" />
          <stop offset="1" stopColor="#e6eaff" />
        </linearGradient>
        <linearGradient id="edge">
          <stop stopColor="#c5ccff" />
          <stop offset=".5" stopColor="#7680e9" />
          <stop offset="1" stopColor="#adb7ff" />
        </linearGradient>
        <filter id="blur" x="-40%" width="180%" y="-100%" height="300%">
          <feGaussianBlur stdDeviation="9" />
        </filter>
        <path
          id="tile"
          d="M82 80Q74 76 82 72L142 41Q150 37 158 41L218 72Q226 76 218 80L158 111Q150 115 142 111Z"
        />
        <path id="side" d="M78 76v6q0 3 4 5l60 31q8 4 16 0l60-31q4-2 4-5v-6" />
      </defs>
      <g stroke="#a7b2f7" strokeLinecap="round">
        <path
          opacity=".5"
          strokeDasharray="3 5"
          d="m31 113 99 51q20 10 40 0l100-51M35 78l104-54q11-6 22 0l106 54M60 92v25m180-25v25"
        />
        <path opacity=".28" d="m11 98 108 56m170-56-108 56M58 74 130 37m112 37-72-37" />
        <circle cx="60" cy="117" r="3" fill="#dee3ff" />
        <circle cx="240" cy="117" r="3" fill="#dee3ff" />
        <path d="M64 55h12m-6-6v12m160-27h8m-4-4v8M209 156h10m-5-5v10" />
      </g>
      <use href="#tile" y="50" fill="#4655de" opacity=".18" filter="url(#blur)" />
      {[39, 20, 0].map((y, i) => (
        <g transform={'translate(0 ' + y + ')'} key={y}>
          <use href="#side" fill={i === 0 ? '#5963da' : 'url(#edge)'} stroke="#7886e3" />
          <use
            href="#tile"
            fill={i === 0 ? 'url(#plate)' : 'url(#glass)'}
            stroke="#8896ed"
            strokeWidth="1.2"
          />
          {i === 1 && <use href="#tile" fill="#aab6ff" opacity=".4" />}
          <path d="m161 113 7-3.5m4-2 3-1.5" stroke="white" strokeLinecap="round" opacity=".88" />
        </g>
      ))}
      <g transform="matrix(1 .51 -1 .51 150 46)">
        {[0, 1, 2, 3].map((i) =>
          [0, 1, 2, 3].map((j) => (
            <rect
              key={i + '-' + j}
              x={i * 15}
              y={j * 15}
              width="12"
              height="12"
              rx="2"
              fill={j === 0 ? '#6876ea' : '#c5ceff'}
              stroke={j === 0 ? '#5261d8' : '#a6b2fa'}
              strokeWidth=".65"
            />
          )),
        )}
      </g>
      <path d="M211 19q1 15 15 17-14 2-15 17-2-15-16-17 14-2 16-17Z" fill="#757ff0" />
      <circle cx="91" cy="143" r="2.4" fill="#94a2ef" />
    </svg>
  )
}
async function finish(d: Dataset) {
  await refresh()
  dialog()
  if (get().pid === d.project) open('table', d)
}
export function uploadFile(file: File) {
  const form = new FormData()
  form.append('file', file)
  return run(async () => dialog('import', await request<Upload>('/uploads', form)))
}
export function Welcome() {
  const { busy, ws, pid } = useStore()
  const sources = useSources((s) => s.items)
  return (
    <div className="welcome fill">
      <div className="dots" />
      <div className="welcome-body">
        <Layers />
        <h1>开始数据分析</h1>
        <p>将文件拖放到此处，或选择一种方式开始</p>
        <div className="row">
          <Button variant="default" disabled={!!busy} onClick={platform.pickFile}>
            <FileUp />
            导入文件
          </Button>
          <Button disabled={!!busy} onClick={() => dialog('source')}>
            <Database />
            连接数据库
          </Button>
        </div>
        <div className="row welcome-links">
          <button onClick={() => dialog('project')}>新建项目</button>
          <button onClick={() => dialog('open')}>打开项目</button>
          <button onClick={() => dialog('reference')}>引用本地文件</button>
        </div>
        <small>{busy ? '正在处理数据…' : '支持 CSV、XLSX 和 Parquet 格式'}</small>
        {ws.projects.length > 1 && (
          <div className="row welcome-links">
            最近项目{' '}
            {ws.projects
              .filter((p) => p.id !== pid)
              .slice(0, 3)
              .map((p) => (
                <button key={p.id} onClick={() => switchProject(p.id)}>
                  {p.name}
                </button>
              ))}
          </div>
        )}
        {sources.length > 0 && (
          <div className="row welcome-links">
            最近数据源{' '}
            {sources.slice(0, 3).map((s) => (
              <button key={s.id} onClick={() => (s.connected ? openLive(s) : dialog('source', s))}>
                {s.name}
              </button>
            ))}
          </div>
        )}
        <button className="guide" onClick={() => dialog('guide')}>
          第一次使用？查看快速指南
        </button>
      </div>
    </div>
  )
}
export function ImportDialog() {
  const { modalArg, busy, pid } = useStore()
  const [m, meta] = useState(modalArg as Upload)
  const changeSheet = (sheet: string) =>
    run(async () =>
      meta(await request<Upload>('/uploads/' + m.upload + '?sheet=' + encodeURIComponent(sheet))),
    )
  const submit = () =>
    run(
      async () =>
        finish(
          await request<Dataset>('/import', {
            project: pid,
            upload: m.upload,
            name: m.name,
            types: m.types,
            sheet: m.sheet,
          }),
        ),
      '已保存 · ' + get().ws.projects.find((p) => p.id === pid)?.path,
    )
  return (
    <Modal title="导入数据" wide>
      <div className="row">
        <label className="grow">
          数据集名称
          <input value={m.name} onChange={(e) => meta({ ...m, name: e.target.value })} />
        </label>
        {m.sheets.length > 0 && (
          <label>
            工作表
            <select value={m.sheet ?? ''} onChange={(e) => changeSheet(e.target.value)}>
              {m.sheets.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p>确认字段类型 · 预览前 5 行 {m.encoding && ' · ' + m.encoding}</p>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              {Object.keys(m.types).map((k) => (
                <th key={k}>
                  {k}
                  <select
                    aria-label={k + ' 类型'}
                    value={m.types[k]}
                    onChange={(e) => meta({ ...m, types: { ...m.types, [k]: e.target.value } })}
                  >
                    {[...(m.encoding || m.sheet ? [] : ['原类型']), ...types].map((t) => (
                      <option key={t}>{t}</option>
                    ))}
                  </select>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {m.preview.map((r, i) => (
              <tr key={i}>
                {r.map((v, j) => (
                  <td key={j}>{v ?? '—'}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="actions">
        <Button onClick={() => dialog()} disabled={!!busy}>
          取消
        </Button>
        <Button variant="default" disabled={!!busy || !m.name.trim()} onClick={submit}>
          {busy ? <LoaderCircle className="spin" /> : <UploadCloud />}确认导入
        </Button>
      </div>
    </Modal>
  )
}
