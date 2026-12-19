import { useState } from 'react'
import { request, type Dataset, ApiError } from '@aether/api-client'
import { WandSparkles, Check, LoaderCircle } from 'lucide-react'
import { Button, Table } from './ui'
import { types } from './DataView'
import { useStore, open, run, updateDataset, refresh, log, type Tab } from './store'
const labels = {
  fill: '填充缺失值',
  drop: '删除缺失行',
  duplicate: '删除重复行',
  convert: '转换字段类型',
  date: '标准化日期',
  outlier: '标记异常值',
}
type Rule = { field: string; op: keyof typeof labels; value: string; dtype: string }
type Preview = {
  id: string
  base: number
  sample: Record<string, string>[]
  affected: number
  label: string
  origin: string
}
export function Clean({ d, tab }: { d: Dataset; tab: Tab }) {
  const { selection } = useStore()
  const [rule, edit] = useState<Rule>({
    field: selection?.field ?? Object.keys(d.fields)[0],
    op: 'fill',
    value: '',
    dtype: '文本',
    ...(tab.initial?.rule as Partial<Rule>),
  })
  const [origin, agent] = useState(tab.initial?.agent_task)
  const [preview, show] = useState<Preview>()
  const [busy, status] = useState('')
  const [error, err] = useState('')
  const api = '/data/' + d.id + '/preview'
  function update(r: Partial<Rule>) {
    edit({ ...rule, ...r })
    agent(undefined)
    show(undefined)
    err('')
  }
  function generate() {
    status('preview')
    err('')
    show(undefined)
    run(async () => {
      try {
        show(await request<Preview>(api, { version: d.version, rule, agent_task: origin }))
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) await refresh()
        err((e as Error).message)
        throw e
      } finally {
        status('')
      }
    })
  }
  function decide(decision: string) {
    if (!preview) return
    status(decision)
    run(async () => {
      try {
        const data = await request<Dataset>(api + '/' + preview.id + '/' + decision, {})
        show(undefined)
        if (decision === 'accept') {
          updateDataset(data)
          open('table', data)
          log('已提交清洗 · v' + data.version, false, true)
        } else log(decision === 'cancel' ? '已取消，数据未更改' : '已拒绝，数据未更改', false, true)
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          await refresh()
          show(undefined)
          agent(undefined)
        }
        err((e as Error).message)
        throw e
      } finally {
        status('')
      }
    })
  }
  return (
    <div className="content">
      <h2>
        <WandSparkles />
        清洗预览
      </h2>
      <p>
        {d.name} · 全表 {d.n.toLocaleString()} 行 · v{d.version} · {origin ? 'Agent 建议' : '手动规则'}
      </p>
      <div className="form-grid">
        <label>
          处理规则
          <select value={rule.op} onChange={(e) => update({ op: e.target.value as Rule['op'] })}>
            {Object.entries(labels).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
        </label>
        {rule.op !== 'duplicate' && (
          <label>
            字段
            <select value={rule.field} onChange={(e) => update({ field: e.target.value })}>
              {Object.keys(d.fields).map((k) => (
                <option key={k}>{k}</option>
              ))}
            </select>
          </label>
        )}
        {rule.op === 'fill' && (
          <label>
            填充值
            <input value={rule.value} onChange={(e) => update({ value: e.target.value })} />
          </label>
        )}
        {rule.op === 'convert' && (
          <label>
            目标类型
            <select value={rule.dtype} onChange={(e) => update({ dtype: e.target.value })}>
              {types
                .slice(0, 5)
                .concat('布尔')
                .map((k) => (
                  <option key={k}>{k}</option>
                ))}
            </select>
          </label>
        )}
      </div>
      <p>
        {
          {
            duplicate: '按所有数据列匹配，保留首条记录。',
            outlier: '按 1.5 倍四分位距识别异常，新增标记列，保留原值。',
            date: '支持年、月、日和常见数字分隔符，统一为 YYYY-MM-DD。',
            fill: '仅填充空值，不替换空字符串。',
            drop: '删除所选列为空值的记录。',
            convert: '按目标类型转换整列，转换失败时保留原版本。',
          }[rule.op]
        }
      </p>
      <Button onClick={generate} disabled={!!busy} variant="default">
        {busy === 'preview' && <LoaderCircle className="spin" />}计算预览
      </Button>
      {error && <p className="err">{error}</p>}
      {preview && (
        <>
          <h3>
            {preview.label} · 影响 {preview.affected} 行
          </h3>
          {preview.base !== d.version ? (
            <p>版本已变化，请重新计算预览。</p>
          ) : (
            <>
              <Table rows={preview.sample} />
              <div className="actions">
                <Button onClick={() => decide('cancel')}>取消</Button>
                <Button disabled={!!busy} onClick={() => decide('reject')}>
                  拒绝
                </Button>
                <Button disabled={!!busy} variant="default" onClick={() => decide('accept')}>
                  <Check />
                  确认并保存新版本
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}
