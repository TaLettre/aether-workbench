import * as Dialog from '@radix-ui/react-dialog'
import * as Dropdown from '@radix-ui/react-dropdown-menu'
import { X, ChevronDown, LoaderCircle } from 'lucide-react'
import { type ReactNode, type ButtonHTMLAttributes, useEffect, useState } from 'react'
import { clsx } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { cva } from 'class-variance-authority'
import { dialog, fail, useStore, set, reveal, run, refresh } from './store'
import { request } from '@aether/api-client'
import { platform } from './platform'
const button = cva('btn', {
  variants: {
    variant: {
      default: 'primary',
      outline: 'outline-btn',
      ghost: 'ghost',
      danger: 'danger',
      icon: 'icon-btn',
    },
  },
})
type Btn = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'default' | 'outline' | 'ghost' | 'icon' | 'danger'
}
export function Button({ className, variant = 'outline', ...props }: Btn) {
  return <button type="button" className={twMerge(clsx(button({ variant }), className))} {...props} />
}
export function Icon({ title, ...props }: Btn & { title: string }) {
  return <Button variant="icon" title={title} aria-label={title} {...props} />
}
export function Menu({
  trigger,
  items,
  align = 'start',
}: {
  trigger: ReactNode
  items: (null | false | [ReactNode, () => void, boolean?])[]
  align?: 'start' | 'end'
}) {
  return (
    <Dropdown.Root>
      <Dropdown.Trigger asChild>{trigger}</Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content collisionPadding={6} sideOffset={5} align={align} className="menu">
          {items.map((it, i) =>
            it === null ? (
              <Dropdown.Separator key={i} className="sep" />
            ) : (
              it && (
                <Dropdown.Item key={i} disabled={it[2]} onSelect={it[1]}>
                  {it[0]}
                </Dropdown.Item>
              )
            ),
          )}
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  )
}
export function Modal({
  title,
  children,
  wide = false,
  close = () => dialog(),
}: {
  title: string
  children: ReactNode
  wide?: boolean
  close?: () => void
}) {
  return (
    <Dialog.Root open onOpenChange={(v) => !v && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="veil" />
        <Dialog.Content className={'modal ' + (wide ? 'wide' : '')} aria-describedby={undefined}>
          <div className="row spread">
            <Dialog.Title>{title}</Dialog.Title>
            <Icon title="关闭" onClick={close}>
              <X />
            </Icon>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
export function Busy() {
  return (
    <div className="center muted">
      <LoaderCircle className="spin" />
      正在读取…
    </div>
  )
}
export function Table({ rows, headers }: { rows: Record<string, unknown>[]; headers?: string[] }) {
  const cols = headers ?? Object.keys(rows[0] ?? {})
  if (!rows.length) return <div className="center muted">没有记录</div>
  return (
    <div className="table-scroll">
      <table>
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {cols.map((c) => (
                <td key={c} title={String(r[c] ?? '')}>
                  {r[c] == null ? <span className="null">空值</span> : String(r[c])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
export function useLoad<T>(path: string) {
  const [data, change] = useState<T>()
  const [error, err] = useState('')
  useEffect(() => {
    let live = true
    change(undefined)
    err('')
    request<T>(path)
      .then((v) => live && change(v))
      .catch((e) => {
        if (live) {
          fail(e)
          err(e.message)
        }
      })
    return () => {
      live = false
    }
  }, [path])
  return { data, error }
}
export function Resizer({ side }: { side: 'left' | 'right' | 'bottom' }) {
  const variable = '--' + side + '-size'
  return (
    <div
      role="separator"
      aria-label="调整面板"
      className={'resizer ' + side}
      onPointerDown={(e) => {
        const el = e.currentTarget,
          box = el.parentElement!.getBoundingClientRect()
        el.setPointerCapture(e.pointerId)
        el.onpointermove = (ev) => {
          const n =
            side === 'bottom'
              ? box.bottom - ev.clientY
              : side === 'left'
                ? ev.clientX - box.left
                : box.right - ev.clientX
          const size = Math.round(
            Math.max(
              side === 'left' ? 172 : side === 'right' ? 270 : 90,
              Math.min(n, side === 'bottom' ? innerHeight * 0.55 : innerWidth * 0.4),
            ),
          )
          document.documentElement.style.setProperty(variable, size + 'px')
          platform.set(side + '-size', size)
        }
        el.onlostpointercapture = () => {
          el.onpointermove = null
        }
      }}
    />
  )
}
export function Notice() {
  const toast = useStore((s) => s.toast)
  const undo = useStore((s) => (s.pid === s.undoTrash?.pid ? s.undoTrash : undefined))
  if (!toast) return null
  return (
    <div role="status" className={'notice ' + (toast.error ? 'err' : '')}>
      <span>{toast.message}</span>
      {undo && (
        <Button
          onClick={() =>
            run(async () => {
              await request('/projects/' + undo.pid + '/batch', { action: 'restore', ids: undo.ids })
              await refresh()
              set({ toast: undefined, undoTrash: undefined })
            })
          }
        >
          撤销删除
        </Button>
      )}
      {toast.message.includes('已保存 ·') && <Button onClick={reveal}>打开文件夹</Button>}
      <Icon title="关闭提示" onClick={() => set({ toast: undefined })}>
        <X />
      </Icon>
    </div>
  )
}
export { ChevronDown }
