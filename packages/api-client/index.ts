import type { components } from './schema'
type Schemas = components['schemas']
export type Dataset = Schemas['Dataset']
export type Change = Schemas['Change']
export type Filter = Schemas['Filter']
export type Page = Schemas['Page']
export type Resource = Schemas['Resource']
export type Project = { id: string; name: string; path: string; memory: string; hidden?: number }
export interface Workspace {
  defaultPath?: string
  archived?: Project[]
  preferences: Record<string, string> | null
  projects: Project[]
  datasets: Dataset[]
  resources: (Omit<Resource, 'body' | 'id'> & {
    id: string
    project: string
    updated: string
    revision: number
    dashboard?: number
    file?: string
  })[]
}
export type Upload = {
  name: string
  upload: string
  sheet: string | null
  sheets: string[]
  encoding: string
  types: Record<string, string>
  preview: (string | null)[][]
}
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message)
  }
}
export async function request<T = unknown>(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const form = body instanceof FormData
  const r = await fetch('/api' + path, {
    method: body === undefined ? 'GET' : 'POST',
    body: form ? body : JSON.stringify(body),
    headers: form ? {} : { 'Content-Type': 'application/json' },
    signal,
  })
  if (!r.ok) {
    const detail = (await r.json().catch(() => ({}))).detail
    throw new ApiError(
      typeof detail === 'string'
        ? detail
        : Array.isArray(detail)
          ? detail.map((x) => x.msg).join('，')
          : '无法完成请求，请检查本地服务',
      r.status,
    )
  }
  return r.json()
}
