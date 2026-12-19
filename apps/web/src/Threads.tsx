import { useState, useEffect } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import hljs from 'highlight.js/lib/core'
import sql from 'highlight.js/lib/languages/sql'
import python from 'highlight.js/lib/languages/python'
import json from 'highlight.js/lib/languages/json'
import { Trash2, Pencil } from 'lucide-react'
import { request } from '@aether/api-client'
import { Button, Icon } from './ui'
import { run, fail } from './store'
import type { Task } from './Agent'
for (const [k, v] of Object.entries({ sql, python, json })) hljs.registerLanguage(k, v)
export function ReplyText({ text }: { text: string }) {
  return (
    <div className="markdown">
      <Markdown
        remarkPlugins={[remarkGfm]}
        components={{
          img: () => null,
          a: ({ children }) => <span>{children}</span>,
          code({ children, className }) {
            const code = String(children),
              language = className?.slice(9) ?? ''
            if (!language && !code.includes('\n')) return <code>{children}</code>
            return (
              <>
                <Button onClick={() => run(() => navigator.clipboard.writeText(code), '已复制代码')}>
                  复制代码
                </Button>
                {hljs.getLanguage(language) ? (
                  <code dangerouslySetInnerHTML={{ __html: hljs.highlight(code, { language }).value }} />
                ) : (
                  <code>{code}</code>
                )}
              </>
            )
          },
        }}
      >
        {text}
      </Markdown>
    </div>
  )
}
type Summary = { thread: string; title: string; updated: string; state: string; mode: string }
export function Threads({
  pid,
  states,
  select,
  removed,
}: {
  pid: string
  states: Record<string, string>
  select: (tasks: Task[]) => void
  removed: () => void
}) {
  const [q, search] = useState(''),
    [start, from] = useState(''),
    [end, to] = useState(''),
    [offset, page] = useState(0)
  const [rows, list] = useState<Summary[]>([]),
    [ids, pick] = useState<string[]>([]),
    [stamp, refresh] = useState(0)
  const [editing, set] = useState(''),
    [name, edit] = useState('')
  const base = '/threads/' + pid
  useEffect(() => {
    const abort = new AbortController(),
      params = new URLSearchParams({ q, offset: String(offset) })
    if (start) params.set('start', start)
    if (end) params.set('end', end)
    const id = setTimeout(
      () =>
        request<Summary[]>(base + '?' + params, undefined, abort.signal)
          .then(list)
          .catch((e) => {
            if (!abort.signal.aborted) fail(e)
          }),
      150,
    )
    return () => {
      clearTimeout(id)
      abort.abort()
    }
  }, [q, start, end, offset, stamp, pid])
  function change(action: string, which = ids) {
    if (
      action !== 'rename' &&
      !confirm(
        '永久清理' +
          (action === 'range'
            ? '日期范围内的全部'
            : action === 'all'
              ? '本项目的全部'
              : which.length + ' 条') +
          '会话及工具记录？已保存的资源和数据集将保留。',
      )
    )
      return
    run(
      async () => {
        await request(base, { action, ids: which, title: name, start: start || null, end: end || null })
        set('')
        pick([])
        page(0)
        refresh(stamp + 1)
        if (action !== 'rename') removed()
      },
      action === 'rename' ? '已重命名' : '已清理对话',
    )
  }
  return (
    <div className="thread-list">
      <h3>项目会话与任务</h3>
      <input
        placeholder="搜索标题、提问或回复"
        value={q}
        onChange={(e) => {
          search(e.target.value)
          page(0)
        }}
      />
      <details>
        <summary>按最近使用日期清理</summary>
        <div className="row">
          <input
            type="date"
            value={start}
            onChange={(e) => {
              from(e.target.value)
              page(0)
            }}
          />
          <input
            type="date"
            value={end}
            onChange={(e) => {
              to(e.target.value)
              page(0)
            }}
          />
        </div>
        <Button disabled={!start && !end} onClick={() => change('range')}>
          清理日期范围
        </Button>
      </details>
      <div className="row">
        <Button disabled={!ids.length} onClick={() => change('delete')}>
          删除所选 ({ids.length})
        </Button>
        <Button onClick={() => change('all')}>清空项目会话</Button>
      </div>
      {rows.map((t) => (
        <div
          key={t.thread}
          className="row thread"
          onContextMenu={(e) => {
            e.preventDefault()
            change('delete', [t.thread])
          }}
        >
          <input
            type="checkbox"
            checked={ids.includes(t.thread)}
            onChange={(e) =>
              pick(e.target.checked ? [...ids, t.thread] : ids.filter((i) => i !== t.thread))
            }
          />
          {editing === t.thread ? (
            <>
              <input
                autoFocus
                aria-label="会话名称"
                value={name}
                onChange={(e) => edit(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') change('rename', [editing])
                  if (e.key === 'Escape') set('')
                }}
              />
              <Button onClick={() => change('rename', [editing])}>确认</Button>
            </>
          ) : (
            <>
              <button
                className="history-item grow"
                onClick={() => run(async () => select(await request<Task[]>(base + '/' + t.thread)))}
              >
                {t.title}
                <small>
                  {t.mode} · {states[t.state]} ·{' '}
                  {new Date(t.updated.replace(' ', 'T') + 'Z').toLocaleDateString()}
                </small>
              </button>
              <Icon
                title="重命名会话"
                onClick={() => {
                  set(t.thread)
                  edit(t.title)
                }}
              >
                <Pencil />
              </Icon>
              <Icon title="删除会话" onClick={() => change('delete', [t.thread])}>
                <Trash2 />
              </Icon>
            </>
          )}
        </div>
      ))}
      {!rows.length && <small>没有匹配的对话</small>}
      <div className="row">
        <Button disabled={!offset} onClick={() => page(offset - 30)}>
          上一页
        </Button>
        <Button disabled={rows.length < 30} onClick={() => page(offset + 30)}>
          下一页
        </Button>
      </div>
    </div>
  )
}
