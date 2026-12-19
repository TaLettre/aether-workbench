import { createRoot } from 'react-dom/client'
import { App } from './App'
import { boot } from './store'
import { platform } from './platform'
import './style.css'
for (const side of ['left', 'right', 'bottom']) {
  const width = platform.get(side + '-size')
  if (width) document.documentElement.style.setProperty('--' + side + '-size', width + 'px')
}
createRoot(document.getElementById('root')!).render(<App />)
void boot()
