let desktop = false
let pending: Record<string, string> = {}
let timer = 0
function flush() {
  if (!Object.keys(pending).length) return
  const body = JSON.stringify(pending)
  pending = {}
  void fetch('/api/preferences', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    keepalive: true,
  }).catch(() => {})
}
window.addEventListener('pagehide', flush)
export const platform = {
  hydrate(preferences: Record<string, string> | null) {
    desktop = !!preferences
    for (const [k, v] of Object.entries(preferences ?? {})) {
      localStorage.setItem('aether:' + k, v)
      if (k.endsWith('-size') && v) document.documentElement.style.setProperty('--' + k, v + 'px')
    }
  },
  get(key: string, fallback = '') {
    return localStorage.getItem('aether:' + key) ?? fallback
  },
  set(key: string, value: string | number) {
    localStorage.setItem('aether:' + key, String(value))
    if (desktop) {
      pending[key] = String(value)
      clearTimeout(timer)
      timer = window.setTimeout(flush, 200)
    }
  },
  pickFile() {
    document.getElementById('file-input')?.click()
  },
  setTitle(name: string) {
    document.title = name + ' · Aether'
  },
  credentials: 'backend' as const,
}
