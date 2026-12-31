import { useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode } from 'react'
import { adjustPanel, fitPanel, readPanelLayout, savePanelLayout } from './task-panel-layout.ts'
import type { PanelHandle, PanelLayout, PanelPosition, PanelRect, PanelSize } from './task-panel-layout.ts'

export type TaskPanelKind = 'todo' | 'notice' | 'vote'

type Geometry = { natural: PanelSize; viewport: PanelSize }
type Drag = { pointer: number; handle: PanelHandle; origin: PanelPosition; rect: PanelRect }

const handles = [
  { id: 'move', name: '移动中央窗口', keys: 'ArrowLeft ArrowRight ArrowUp ArrowDown', mark: '⠿' },
  { id: 'width', name: '调整中央窗口宽度', keys: 'ArrowLeft ArrowRight' },
  { id: 'height', name: '调整中央窗口高度', keys: 'ArrowUp ArrowDown' },
  { id: 'corner', name: '调整中央窗口宽高', keys: 'ArrowLeft ArrowRight ArrowUp ArrowDown' },
] as const

/** 只包装中央待办；子组件仍负责动作和回执。用 key 按局与视角重建。 */
export function TaskPanel({ kind, storageKey, contentKey, layoutVersion, children }: {
  kind: TaskPanelKind | null
  storageKey: string
  contentKey: string
  layoutVersion: object
  children: ReactNode
}) {
  const panelRef = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const [layout, setLayout] = useState<PanelLayout>(() => {
    try { return readPanelLayout(window.sessionStorage, storageKey) } catch { return {} }
  })
  const [preview, setPreview] = useState<PanelLayout | null>(null)
  const [geometry, setGeometry] = useState<Geometry | null>(null)

  useLayoutEffect(() => {
    const panel = panelRef.current
    const root = panel?.parentElement
    const body = bodyRef.current
    if (!kind || !panel || !root || !body) return
    const measure = () => {
      // 用同一个内容节点测量默认尺寸，不复制输入框，也不受当前手动宽高影响。
      const { scrollTop } = body
      const viewport = { width: root.clientWidth, height: root.clientHeight }
      panel.setAttribute('data-measuring', '')
      const box = panel.getBoundingClientRect()
      const natural = { width: Math.ceil(box.width), height: Math.ceil(box.height) }
      panel.removeAttribute('data-measuring')
      body.scrollTop = scrollTop
      setGeometry(previous => previous?.natural.width === natural.width && previous.natural.height === natural.height &&
        previous.viewport.width === viewport.width && previous.viewport.height === viewport.height ? previous : { natural, viewport })
    }
    measure()
    const resize = () => {
      if (drag.current) {
        drag.current = null
        setPreview(null)
      }
      measure()
    }
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [kind, layoutVersion])

  useLayoutEffect(() => {
    // 收起或换任务时丢弃未完成的手势；布局只在释放手柄时提交。
    if (!drag.current) return
    drag.current = null
    setPreview(null)
  }, [kind, contentKey])

  function save(next: PanelLayout) {
    setLayout(next)
    try { savePanelLayout(window.sessionStorage, storageKey, next) } catch { /* 浏览器禁止访问存储。 */ }
  }

  function panelRect(): PanelRect | null {
    const panel = panelRef.current
    const root = panel?.parentElement
    if (!panel || !root) return null
    const origin = root.getBoundingClientRect()
    const { left, top, width, height } = panel.getBoundingClientRect()
    return { x: left - origin.left, y: top - origin.top, width, height }
  }

  function startDrag(event: PointerEvent<HTMLButtonElement>, handle: PanelHandle) {
    if (event.button !== 0 || drag.current || !geometry) return
    const rect = panelRect()
    if (!rect) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { pointer: event.pointerId, handle, origin: { x: event.clientX, y: event.clientY }, rect }
    setPreview(layout)
  }

  function dragLayout(event: PointerEvent<HTMLButtonElement>, current: Drag) {
    return geometry ? adjustPanel(layout, current.rect, current.handle,
      { x: event.clientX - current.origin.x, y: event.clientY - current.origin.y }, geometry.natural, geometry.viewport) : layout
  }

  function moveDrag(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current
    if (!current || current.pointer !== event.pointerId) return
    event.stopPropagation()
    setPreview(dragLayout(event, current))
  }

  function endDrag(event: PointerEvent<HTMLButtonElement>, commit: boolean) {
    const current = drag.current
    if (!current || current.pointer !== event.pointerId) return
    event.stopPropagation()
    if (commit) {
      const next = dragLayout(event, current)
      if (next !== layout) save(next)
    }
    drag.current = null
    setPreview(null)
  }

  function keyboard(event: KeyboardEvent<HTMLButtonElement>, handle: typeof handles[number]) {
    if (event.key === 'Escape' && drag.current) {
      event.preventDefault()
      event.stopPropagation()
      // 取消布局变化，但仍由原手柄接住松手，不让它落到盘面。
      drag.current = null
      setPreview(null)
      return
    }
    if (!geometry || drag.current || !handle.keys.split(' ').includes(event.key)) return
    const rect = panelRect()
    if (!rect) return
    event.preventDefault()
    event.stopPropagation()
    const step = event.shiftKey ? 32 : 8
    const next = adjustPanel(layout, rect, handle.id, {
      x: event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0,
      y: event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0,
    }, geometry.natural, geometry.viewport)
    if (next !== layout) save(next)
  }

  if (!kind) return null
  const box = geometry ? fitPanel(preview ?? layout, geometry.natural, geometry.viewport) : null
  const style = box ? {
    '--task-width': `${box.width}px`, '--task-height': `${box.height}px`,
    ...(box.x === undefined ? {} : { '--task-x': `${box.x}px` }),
    ...(box.y === undefined ? {} : { '--task-y': `${box.y}px` }),
  } as CSSProperties : undefined
  const expanded = box && geometry && (box.width > geometry.natural.width + 1 || box.height > geometry.natural.height + 1)
  const taller = box && geometry && box.height > geometry.natural.height + 1
  return <div ref={panelRef} className="task-panel" data-kind={kind} style={style}
    data-dragging={preview !== null || undefined} data-expanded={expanded || undefined} data-taller={taller || undefined}>
    {handles.map(handle => <button key={handle.id} type="button" className={`task-panel__handle task-panel__${handle.id}`}
      aria-label={handle.name} title={handle.id === 'move' ? handle.name : undefined} aria-keyshortcuts={handle.keys}
      onPointerDown={event => startDrag(event, handle.id)} onPointerMove={moveDrag}
      onPointerUp={event => endDrag(event, true)} onPointerCancel={event => endDrag(event, false)}
      onLostPointerCapture={event => endDrag(event, false)} onClick={event => event.stopPropagation()}
      onKeyDown={event => keyboard(event, handle)}>{handle.id === 'move' && <span aria-hidden="true">{handle.mark}</span>}</button>)}
    <div ref={bodyRef} className="task-panel__body">{children}</div>
  </div>
}
