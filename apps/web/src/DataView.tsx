import { OriginLine } from './Sources'
import { useState, useMemo, useEffect } from 'react'
import { AgGridReact } from 'ag-grid-react'
import {
  AllCommunityModule,
  ModuleRegistry,
  themeQuartz,
  type ColDef,
  type IDatasource,
} from 'ag-grid-community'
import {
  Columns3,
  Download,
  Filter as Funnel,
  History,
  ListTree,
  Plus,
  Redo2,
  Search,
  Trash2,
  Undo2,
  X,
  ChevronDown,
  Table2,
  RefreshCw,
} from 'lucide-react'
import { request, type Dataset, type Page, type Filter, type Change, ApiError } from '@aether/api-client'
import { formats, saveFile } from './Export'
import { Button, Menu, Modal, Table, Busy, Icon, useLoad } from './ui'
import { set, dialog, open, useStore, run, updateDataset, refresh, log, get, fail } from './store'

ModuleRegistry.registerModules([AllCommunityModule])
export const theme = themeQuartz.withParams({
  fontFamily: 'inherit',
  fontSize: 13,
  backgroundColor: 'var(--panel)',
  foregroundColor: 'var(--ink)',
  headerBackgroundColor: 'var(--soft)',
  headerTextColor: 'var(--ink)',
  borderColor: 'var(--line)',
  rowBorder: { color: 'var(--line)' },
  columnBorder: { color: 'var(--line)' },
  wrapperBorder: false,
  wrapperBorderRadius: 0,
  accentColor: 'var(--accent)',
  rowHoverColor: 'var(--hover)',
  headerHeight: 38,
  rowHeight: 35,
  cellHorizontalPadding: 13,
})
export const types = ['文本', '整数', '金额', '小数', '日期', '时间', '布尔']
export type Props = { d: Dataset }
const ops: Record<Filter['op'], string> = {
  contains: '包含',
  notContains: '不包含',
  equals: '等于',
  notEqual: '不等于',
  startsWith: '开头为',
  endsWith: '结尾为',
  greaterThan: '大于',
  lessThan: '小于',
  greaterThanOrEqual: '大于等于',
  lessThanOrEqual: '小于等于',
  blank: '为空',
  notBlank: '非空',
}
const rid = '__aether_row_id'
export async function change(d: Dataset, body: Partial<Change>) {
  return run(async () => {
    try {
      const next = await request<Dataset>('/data/' + d.id + '/change', { base: d.version, ...body })
      updateDataset(next)
      if (body.op !== 'cell') dialog()
      log(d.name + ' 已保存到 v' + next.version, false, body.op !== 'cell')
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) await refresh()
      throw e
    }
  })
}
export function DataGrid({ d }: Props) {
  const { filters, search, total, selection, busy } = useStore()
  const [ids, selectRows] = useState<number[]>([])
  const [text, query] = useState(search)
  const [error, err] = useState('')
  const [retry, again] = useState(0)
  useEffect(() => {
    const id = setTimeout(() => set({ search: text }), 280)
    return () => clearTimeout(id)
  }, [text])
  const cols = useMemo<ColDef[]>(
    () => [
      {
        headerName: '#',
        colId: rid,
        width: 55,
        pinned: 'left',
        sortable: false,
        editable: false,
        valueGetter: (p) => (p.node?.rowIndex ?? 0) + 1,
        cellClass: 'number-cell',
      },
      ...Object.entries(d.fields).map(([field, t]) => ({
        field,
        headerName: field,
        minWidth: 110,
        width: Math.max(t === 'DATE' ? 136 : 122, field.length * 15 + 52),
        editable: true,
        cellDataType: false,
        cellClass: /INT|DECIMAL|DOUBLE|FLOAT/.test(t) ? 'ag-right-aligned-cell' : '',
        headerTooltip: field + ' · ' + t,
        cellRenderer: ({ value, data }: { value: string | null; data: object }) =>
          value === null && data ? <span className="null">空值</span> : value,
      })),
    ],
    [d.fields],
  )
  const ds = useMemo<IDatasource>(() => {
    let live = true
    return {
      destroy() {
        live = false
      },
      async getRows(p) {
        const sort = p.sortModel[0]
        try {
          const result = await request<Page>('/data/' + d.id + '/rows', {
            version: d.version,
            start: p.startRow,
            limit: p.endRow - p.startRow,
            order: sort?.colId,
            desc: sort?.sort === 'desc',
            filters,
            search,
          })
          if (!live) return
          err('')
          set({ total: result.total })
          p.successCallback(result.rows, result.total)
        } catch (e) {
          if (live) {
            p.failCallback()
            err((e as Error).message)
            fail(e)
          }
        }
      },
    }
  }, [d.id, d.version, search, filters, retry])
  return (
    <div className="stack fill">
      <OriginLine d={d} key={d.version} />
      <div className="toolbar">
        <Button variant="ghost" onClick={() => open('profile')}>
          <ListTree />
          字段概览
        </Button>
        <span className="divider" />
        <Button variant="ghost" className={filters.length ? 'on' : ''} onClick={() => dialog('filter')}>
          <Funnel />
          筛选{filters.length || ''}
        </Button>
        <Menu
          trigger={
            <Button variant="ghost">
              <Plus />
              增删
              <ChevronDown />
            </Button>
          }
          items={[
            [
              <>
                <Plus />
                新增行
              </>,
              () => dialog('addRow'),
            ],
            [
              <>
                <Columns3 />
                新增列
              </>,
              () => dialog('addColumn'),
            ],
            null,
            [
              <>
                <Trash2 />
                删除选中行
              </>,
              () => dialog('deleteRow'),
              !selection?.row,
            ],
            [
              <>
                <Trash2 />
                删除选中列
              </>,
              () => dialog('deleteColumn'),
              !selection?.field,
            ],
          ]}
        />
        <span className="divider" />
        <Icon title="撤销" disabled={!d.parent || !!busy} onClick={() => change(d, { op: 'undo' })}>
          <Undo2 />
        </Icon>
        <Icon title="重做" disabled={!d.redo.length || !!busy} onClick={() => change(d, { op: 'redo' })}>
          <Redo2 />
        </Icon>
        <Icon title="版本记录" onClick={() => open('history')}>
          <History />
        </Icon>
        <div className="grow" />
        <label className="search-box">
          <Search />
          <input
            aria-label="搜索全表"
            placeholder="搜索全表"
            value={text}
            onChange={(e) => query(e.target.value)}
          />
          {text && (
            <Icon title="清空搜索" onClick={() => query('')}>
              <X />
            </Icon>
          )}
        </label>
        <Menu
          align="end"
          trigger={
            <Button variant="ghost">
              <Download />
              导出
              <ChevronDown />
            </Button>
          }
          items={['全表', '筛选结果', '选中记录'].flatMap((label, i) =>
            formats.map((fmt): [string, () => void, boolean] => [
              '导出' + label + ' · ' + fmt.toUpperCase(),
              () =>
                saveFile(d.name + ' · ' + label + '.' + fmt, () => ({
                  table: {
                    did: d.id,
                    version: d.version,
                    ...(i === 1 ? { filters, search } : i === 2 ? { ids } : {}),
                  },
                })),
              i === 1 ? !filters.length && !search : i === 2 && !ids.length,
            ]),
          )}
        />
      </div>
      {filters.length > 0 && (
        <div className="row chips">
          {filters.map((f, i) => (
            <button key={i} onClick={() => set({ filters: filters.filter((x) => x !== f) })}>
              {f.field} {ops[f.op]} {f.value}
              <X />
            </button>
          ))}
        </div>
      )}
      <div className="fill grid-wrap">
        <AgGridReact
          theme={theme}
          columnDefs={cols}
          datasource={ds}
          rowSelection={{ mode: 'multiRow', headerCheckbox: false }}
          onSelectionChanged={(p) => selectRows(p.api.getSelectedRows().map((r) => Number(r[rid])))}
          rowModelType="infinite"
          cacheBlockSize={150}
          maxBlocksInCache={8}
          suppressMultiSort
          suppressFieldDotNotation
          readOnlyEdit
          stopEditingWhenCellsLoseFocus
          getRowId={(p) => p.data[rid]}
          onCellFocused={(p) => {
            const field = typeof p.column === 'string' ? p.column : p.column?.getColId()
            const id = p.rowIndex != null ? p.api.getDisplayedRowAtIndex(p.rowIndex)?.data?.[rid] : null
            set({
              selection: { row: id ? Number(id) : undefined, field: field === rid ? undefined : field },
            })
          }}
          onCellEditRequest={(p) => {
            if (p.newValue !== p.oldValue && p.data)
              change(d, {
                op: 'cell',
                field: p.colDef.field,
                row: Number(p.data[rid]),
                value: p.newValue == null ? null : String(p.newValue),
              })
          }}
        />
        {error ? (
          <div className="blank-grid">
            {error}
            <Button onClick={() => again(retry + 1)}>
              <RefreshCw />
              重试
            </Button>
          </div>
        ) : (
          total === 0 && (
            <div className="blank-grid">
              {d.n ? '没有匹配结果' : '数据表暂无记录'}
              {d.n > 0 && (
                <Button
                  onClick={() => {
                    query('')
                    set({ filters: [], search: '' })
                  }}
                >
                  清空条件
                </Button>
              )}
            </div>
          )
        )}
      </div>
    </div>
  )
}
export function DataDialog({ d, name }: Props & { name: string }) {
  const { filters, selection, busy } = useStore()
  const [field, select] = useState(selection?.field ?? Object.keys(d.fields)[0])
  const [op, choose] = useState<Filter['op']>('contains')
  const [value, val] = useState('')
  const [dtype, type] = useState(types[0])
  const [values, more] = useState<Record<string, string>>({})
  const labels: Record<string, string> = {
    filter: '全表筛选',
    addColumn: '新增列',
    addRow: '新增行',
    deleteRow: '删除选中行',
    deleteColumn: '删除选中列',
    restore: '恢复历史版本',
  }
  const target = get().modalArg as number
  function submit() {
    if (name === 'filter') {
      set({ filters: [...filters, { field, op, value }], dialog: '' })
      return
    }
    change(d, {
      op: name as Change['op'],
      field: name === 'addColumn' ? value : field,
      row: selection?.row,
      dtype,
      values,
      target: name === 'restore' ? target : undefined,
    })
  }
  const danger = name.startsWith('delete') || name === 'restore'
  return (
    <Modal title={labels[name]}>
      <form
        className="stack gap"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
      >
        {name === 'filter' ? (
          <>
            <label>
              字段
              <select value={field} onChange={(e) => select(e.target.value)}>
                {Object.keys(d.fields).map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            </label>
            <label>
              条件
              <select value={op} onChange={(e) => choose(e.target.value as Filter['op'])}>
                {Object.entries(ops).map(([k, v]) => (
                  <option value={k} key={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            {!['blank', 'notBlank'].includes(op) && (
              <label>
                值<input autoFocus value={value} onChange={(e) => val(e.target.value)} />
              </label>
            )}
          </>
        ) : name === 'addColumn' ? (
          <>
            <label>
              字段名
              <input required value={value} onChange={(e) => val(e.target.value)} />
            </label>
            <label>
              字段类型
              <select value={dtype} onChange={(e) => type(e.target.value)}>
                {types.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
            </label>
          </>
        ) : name === 'addRow' ? (
          Object.keys(d.fields).map((k) => (
            <label key={k}>
              {k}
              <input
                placeholder={d.fields[k]}
                onChange={(e) => more({ ...values, [k]: e.target.value })}
              />
            </label>
          ))
        ) : (
          <p>
            {name === 'restore'
              ? '将当前数据从 v' + d.version + ' 恢复到 v' + target + '。'
              : name === 'deleteColumn'
                ? '将删除「' + field + '」整列，涉及 ' + d.n + ' 行。'
                : '将删除行 ID 为 ' + selection?.row + ' 的记录。'}
            历史版本仍会保留。
          </p>
        )}
        <div className="actions">
          <Button onClick={() => dialog()}>取消</Button>
          <Button type="submit" disabled={!!busy} variant={danger ? 'danger' : 'default'}>
            {name === 'filter' ? '应用筛选' : '确认' + labels[name]}
          </Button>
        </div>
      </form>
    </Modal>
  )
}
type HistoryData = {
  versions: {
    version: number
    parent: number
    label: string
    source: string
    affected: number
    created: string
    rule: object
  }[]
  events: { action: string; base: number; result: number; created: string }[]
}
export function HistoryView({ d }: Props) {
  const { data, error } = useLoad<HistoryData>('/data/' + d.id + '/history?v=' + d.version)
  const [left, pick] = useState(d.parent ?? 1)
  const diff = useLoad<{
    counts: Record<string, number>
    sample: { rid: string; action: string; before_value: string; after_value: string }[]
    fields: Record<string, string[]>
  }>('/data/' + d.id + '/diff?left=' + left + '&right=' + d.version)
  return (
    <div className="content">
      <h2>
        <History />
        版本记录
      </h2>
      <p>
        {d.name} · 当前 v{d.version}
      </p>
      {error || !data
        ? error || <Busy />
        : data.versions.map((v) => (
            <div className={'version ' + (v.version === left ? 'chosen' : '')} key={v.version}>
              <div className="row spread">
                <b>
                  v{v.version}　{v.label}
                </b>
                <div className="row">
                  <Button disabled={v.version === d.version} onClick={() => pick(v.version)}>
                    比较
                  </Button>
                  <Button
                    disabled={v.version === d.version}
                    onClick={() => dialog('restore', v.version)}
                  >
                    恢复
                  </Button>
                </div>
              </div>
              <details>
                <summary>
                  {v.source} · {v.affected} 行 · {v.created} UTC
                </summary>
                <pre>{JSON.stringify(v.rule, null, 2)}</pre>
              </details>
            </div>
          ))}
      {left !== d.version && (
        <>
          <h3>
            v{left} 与 v{d.version} 的差异
          </h3>
          {diff.error ||
            (!diff.data ? (
              <Busy />
            ) : (
              <>
                <p>
                  {Object.entries(diff.data.counts)
                    .map(([k, v]) => k + ' ' + v + ' 行')
                    .join('，') || '无记录值变化'}{' '}
                  · 最多列出 20 行
                </p>
                {Object.entries(diff.data.fields).map(([k, v]) => (
                  <p key={k}>
                    {k}　{v[0] ?? '无'} → {v[1] ?? '无'}
                  </p>
                ))}
                {diff.data.sample.map((r) => (
                  <details className="version" key={r.rid}>
                    <summary>
                      {r.action} · 行 ID {r.rid}
                    </summary>
                    <Table
                      rows={[JSON.parse(r.before_value), JSON.parse(r.after_value)].filter(Boolean)}
                    />
                  </details>
                ))}
              </>
            ))}
        </>
      )}
      <details>
        <summary>查看操作记录</summary>
        <Table
          rows={
            data?.events.map((e) => ({
              操作: e.action,
              原版本: e.base,
              结果: e.result,
              时间: e.created,
            })) ?? []
          }
        />
      </details>
    </div>
  )
}
export function Profile({ d }: Props) {
  const { data, error } = useLoad<
    { name: string; type: string; missing: number; unique: number; min: string; max: string }[]
  >('/data/' + d.id + '/profile?v=' + d.version)
  return (
    <div className="content">
      <h2>
        <ListTree />
        字段概览
      </h2>
      <div className="row spread">
        <p>
          {d.name} · {d.n.toLocaleString()} 行 · v{d.version}
        </p>
        <Button onClick={() => open('table')}>
          <Table2 />
          查看数据
        </Button>
      </div>
      {error ||
        (!data ? (
          <Busy />
        ) : (
          <Table
            rows={data.map((r) => ({
              字段: r.name,
              类型: r.type,
              缺失值: r.missing,
              近似唯一值: r.unique,
              最小值: r.min,
              最大值: r.max,
            }))}
          />
        ))}
    </div>
  )
}
