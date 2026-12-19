import { ResultMenu } from './ResultMenu'
import { Environment } from './Sources'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Play, Download, Braces, History, Database } from 'lucide-react'
import { request } from '@aether/api-client'
import { Busy, Button, Menu, Table } from './ui'
import { useStore, run, log, refresh, set } from './store'
import { formats, saveFile } from './Export'
import { Saves, useBody, type Result, type DocumentProps } from './Resources'
const Editor = lazy(() => import('./Editor'))
type Meta = {
  tables: {
    name: string
    origin?: { name: string; updated: string; sql: string }
    fields: Record<string, string>
  }[]
  history: { sql: string; created: string; status: string }[]
}
type Response = Result & {
  scope?: object
  token?: string
  rollback?: boolean
  changes?: {
    name: string
    action: string
    before: number
    after: number
    affected: number
    statements: string[]
    diff?: Record<string, string>[]
    sample?: Record<string, string>[]
    fields?: Record<string, string>
  }[]
}
export function Changes({ result }: { result: Response }) {
  return (
    <div className="impact">
      {result.changes?.map((c, i) => (
        <div key={i}>
          <b>
            {c.name} · {c.statements.join(' / ')}
          </b>
          <p>
            {c.before} → {c.after} 行 · 累计影响 {c.affected} 行次{' '}
            {c.action === 'drop' ? ' · 将移入回收站并隐藏关联资源' : ''}
          </p>
          {!!c.diff?.length && (
            <details open>
              <summary>变更示例 · 最多 5 行</summary>
              <Table rows={c.diff} />
            </details>
          )}
          {c.fields && (
            <small>
              {Object.entries(c.fields)
                .map(([k, v]) => k + ' ' + v)
                .join(' · ')}
            </small>
          )}
          {!!c.sample?.length && (
            <details>
              <summary>提交后前 5 行</summary>
              <Table rows={c.sample} />
            </details>
          )}
        </div>
      ))}
    </div>
  )
}
export function Code(props: DocumentProps) {
  const { d, version, initial, name, rename } = props
  const { busy, filters, search } = useStore()
  const [code, edit] = useState(String(initial.code ?? 'SELECT *\nFROM data\nLIMIT 100'))
  const [result, output] = useState<Response>()
  const [applied, scope] = useState(Boolean((initial.filters as unknown[])?.length || initial.search))
  const [error, err] = useState('')
  const [meta, update] = useState<Meta>()
  const selection = useRef(() => '')
  const appliedScope = applied
    ? { filters: initial.filters ?? filters, search: initial.search ?? search }
    : {}
  const body = { code, ...appliedScope }
  useBody(props, body)
  useEffect(() => {
    set((s) => ({ editor: { ...s.editor, resultId: result?.object?.id } }))
  }, [result])
  const api = '/data/' + d.id + '/sql'
  const load = () =>
    run(async () => {
      update(await request<Meta>(api))
    })
  useEffect(() => {
    output(undefined)
    void load()
  }, [version])
  function execute(sql: string) {
    if (busy || result?.token) return
    run(async () => {
      output(undefined)
      err('')
      try {
        const r = await request<Response>(api, { sql, version, ...appliedScope })
        output({ ...r, sql: r.sql || sql, scope: appliedScope })
        log(
          'SQL · ' +
            d.name +
            ' · ' +
            (r.token ? '等待确认' : r.rollback ? '已回滚' : '返回 ' + r.rows.length + ' 行'),
        )
      } catch (e) {
        err((e as Error).message)
        throw e
      } finally {
        void load()
      }
    })
  }
  const decide = (accept: boolean) =>
    run(
      async () => {
        await request(api + '/' + result!.token + '/' + (accept ? 'commit' : 'rollback'), {})
        output(undefined)
        await refresh()
        void load()
      },
      accept ? '已提交到项目版本' : '已丢弃预览',
    )
  const tables = meta?.tables ?? []
  const words = [
    'data',
    ...tables.flatMap((t) =>
      [t.name, ...Object.keys(t.fields)].map((k) => '"' + k.replaceAll('"', '""') + '"'),
    ),
  ]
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
          title="格式化 SQL"
          onClick={() =>
            run(async () =>
              edit(
                (await import('sql-formatter')).format(code, {
                  language: 'postgresql',
                  keywordCase: 'upper',
                }),
              ),
            )
          }
        >
          <Braces />
          格式化
        </Button>
        <Button
          variant="default"
          title="执行选区或整个脚本 · Ctrl Enter"
          disabled={!!busy || !!result?.token}
          onClick={() => execute(selection.current() || code)}
        >
          <Play />
          运行 SQL
        </Button>
      </div>
      <div className="toolbar source-line">
        <Environment />
        <Menu
          trigger={
            <Button variant="ghost">
              <Database />
              表结构
            </Button>
          }
          items={tables.map((t) => [
            <span>
              {t.name} ·{' '}
              {t.origin
                ? '快照 ' + (t.origin.name || '连接已移除') + ' ' + t.origin.updated + ' UTC'
                : '本地'}
              {t.origin && <small className="block">{t.origin.sql.slice(0, 120)}</small>}
              <small className="block">{Object.keys(t.fields).join(' · ')}</small>
            </span>,
            () => edit(code + '\nSELECT * FROM "' + t.name.replaceAll('"', '""') + '" LIMIT 100;'),
          ])}
        />
        {tables.length > 1 && (
          <Menu
            trigger={<Button>跨表关联</Button>}
            items={tables
              .filter((t) => t.name !== d.name)
              .flatMap((t) => {
                const q = (v: string) => '"' + v.replaceAll('"', '""') + '"'
                return Object.keys(d.fields)
                  .filter((k) => k in t.fields)
                  .map((k): [string, () => void] => [
                    t.name + ' · ' + k,
                    () =>
                      edit(
                        'SELECT a.*, b.* EXCLUDE (' +
                          q(k) +
                          ')\nFROM data AS a\nLEFT JOIN ' +
                          q(t.name) +
                          ' AS b ON a.' +
                          q(k) +
                          ' = b.' +
                          q(k),
                      ),
                  ])
              })}
          />
        )}
        <Menu
          trigger={
            <Button variant="ghost">
              <History />
              执行历史
            </Button>
          }
          items={
            meta?.history.length
              ? meta.history.map((r) => [
                  <span>
                    {r.created} · {r.status}
                    <small className="block">{r.sql.slice(0, 75)}</small>
                  </span>,
                  () => edit(r.sql),
                ])
              : [['暂无执行记录', () => {}, true]]
          }
        />
        <Menu
          trigger={<Button variant="ghost">AI 辅助</Button>}
          items={[
            '根据需求生成 SQL',
            '解释当前 SQL 的统计口径',
            '优化当前 SQL 并保留语义',
            '修复当前 SQL 的错误',
          ].map((text) => [
            text,
            () =>
              set({
                right: true,
                assistantPrompt:
                  text +
                  '。' +
                  (text.startsWith('解释') ? '仅解释，不执行更改。' : '请先执行查询验证。'),
              }),
          ])}
        />
        <small>
          data = {d.name} · v{version}
        </small>
        <div className="grow" />
        {!!(filters.length || search || initial.filters || initial.search) && (
          <label>
            <input type="checkbox" checked={applied} onChange={(e) => scope(e.target.checked)} />
            使用筛选结果
          </label>
        )}
      </div>
      <Suspense fallback={<Busy />}>
        <Editor
          language="sql"
          value={code}
          onChange={edit}
          controls={{ selection, words, error, run: execute }}
        />
      </Suspense>
      <div className="content result">
        <div className="row">
          <ResultMenu object={result?.object} />
          <b>{result?.token ? '变更预览 · 尚未提交' : '查询结果'}</b>
          <div className="grow" />
          {result && !result.token && !result.rollback && !!result.columns.length && (
            <Menu
              trigger={
                <Button title="重新执行该只读查询并分块保存全部结果">
                  <Download />
                  导出完整结果
                </Button>
              }
              items={formats.map((fmt) => [
                fmt.toUpperCase(),
                () =>
                  saveFile(name + '.' + fmt, () => ({
                    table: result.object
                      ? { did: result.object.id, version: result.object.version }
                      : { did: d.id, version, sql: result.sql, ...result.scope },
                  })),
              ])}
            />
          )}
        </div>
        {error ? (
          <pre className="err">{error}</pre>
        ) : result ? (
          <>
            {result.token && (
              <>
                <pre>{result.sql}</pre>
                <Changes result={result} />
                <div className="row">
                  <Button disabled={!!busy} onClick={() => decide(false)}>
                    回滚
                  </Button>
                  <Button variant="danger" disabled={!!busy} onClick={() => decide(true)}>
                    确认提交变更
                  </Button>
                </div>
              </>
            )}
            {result.rollback ? (
              <p>事务已回滚，项目未修改。</p>
            ) : (
              !result.token && (
                <p>
                  {result.limited ? '已截取前 500 行' : result.rows.length + ' 行'} · v{version}
                </p>
              )
            )}
            {!!result.rows.length && <Table rows={result.rows} />}
          </>
        ) : (
          <p>
            按 Ctrl Enter 运行选区或整个脚本。用 data
            指代当前表，双引号引用其他表名。写入会先预览，事务须在同一脚本中结束。
          </p>
        )}
      </div>
    </>
  )
}
