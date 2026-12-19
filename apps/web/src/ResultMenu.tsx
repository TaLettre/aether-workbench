import { request, type Dataset } from '@aether/api-client'
import { open, set, get, refresh, run } from './store'
import { Button, Menu } from './ui'
export function ResultMenu({ object }: { object?: Dataset }) {
  if (!object) return null
  const d = object
  function use(kind: 'chart' | 'report' | 'table' | 'query' | 'analysis', agent = false) {
    run(async () => {
      await refresh()
      const row = get().ws.datasets.find((v) => v.project === get().pid && v.id === d.id)
      if (!row) throw Error('结果已过期，请重新运行查询')
      open(kind, row, undefined, undefined, kind === 'analysis' ? { python: true } : undefined)
      if (agent) set({ right: true, assistantPrompt: '请基于当前结果继续分析。' })
    })
  }
  return (
    <Menu
      trigger={<Button>使用结果 · {d.n} 行</Button>}
      items={[
        ['生成图表', () => use('chart')],
        ['撰写报告', () => use('report')],
        ['查看完整结果', () => use('table')],
        ['继续 SQL', () => use('query')],
        ['使用 Python', () => use('analysis')],
        ['交给 Agent', () => use('table', true)],
        [
          '保存为数据集',
          () =>
            run(async () => {
              const name = prompt('保存完整结果为数据集', d.name)
              if (!name) return
              await request('/objects/' + d.id + '/save', { name })
              await refresh()
            }),
        ],
      ]}
    />
  )
}
