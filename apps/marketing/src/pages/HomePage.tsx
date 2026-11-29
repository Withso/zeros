import { useLayoutEffect, useRef } from 'react'
import { HOME_HTML, HOME_JSON_LD } from '../home/markup'
import { startHome } from '../home/runtime'
import '../home/home.css'

/**
 * The homepage: static markup from ../home/markup, with the hero simulation
 * and section previews driven by ../home/runtime. The markup is mounted and
 * torn down with the previews so a remount always starts from a clean page.
 */
export function HomePage() {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const host = ref.current
    if (!host) return
    host.innerHTML = HOME_HTML
    document.head.querySelectorAll('script[data-home-ld]').forEach((script) => script.remove())
    const scripts = HOME_JSON_LD.map((json) => {
      const script = document.createElement('script')
      script.type = 'application/ld+json'
      script.dataset.homeLd = ''
      script.textContent = json
      document.head.appendChild(script)
      return script
    })
    const stop = startHome(host)
    return () => {
      stop()
      host.innerHTML = ''
      scripts.forEach((script) => script.remove())
    }
  }, [])

  return <div ref={ref} className="zh" />
}
