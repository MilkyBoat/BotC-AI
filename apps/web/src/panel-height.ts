import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent } from 'react'

const viewportGap = 16
const step = 24
const panels = {
  recap: { min: 144, direction: 1 },
  chat: { min: 180, direction: -1 },
} as const

type Panel = keyof typeof panels

export function panelHeightLimits(panel: Panel, viewport: number) {
  const max = Math.max(0, viewport - viewportGap)
  return { min: Math.min(panels[panel].min, max), max }
}

export function resizedPanelHeight(panel: Panel, startHeight: number, deltaY: number, viewport: number) {
  const { min, max } = panelHeightLimits(panel, viewport)
  return Math.round(Math.min(max, Math.max(min, startHeight + deltaY * panels[panel].direction)))
}

export function panelHeightKey(roomId: string, panel: Panel) {
  return `botc:panel-height:${roomId}:${panel}`
}

function readHeight(key: string) {
  try {
    const height = Number(sessionStorage.getItem(key))
    return Number.isFinite(height) && height > 0 ? height : undefined
  } catch { return undefined }
}

/** 只处理顶边／底边调高，不参与窗口内容、开合或中央窗布局。 */
export function usePanelHeight(roomId: string, panel: Panel, open: boolean) {
  const key = panelHeightKey(roomId, panel)
  const panelRef = useRef<HTMLElement>(null)
  const gesture = useRef<{ id: number; y: number; height: number } | null>(null)
  const [saved, setSaved] = useState(() => ({ key, height: readHeight(key) }))
  const [preview, setPreview] = useState<number>()
  const [dragging, setDragging] = useState(false)
  const height = preview ?? (saved.key === key ? saved.height : readHeight(key))
  const style = {
    '--panel-height-min': `${panels[panel].min}px`,
    '--panel-height-gap': `${viewportGap}px`,
    ...(height === undefined ? {} : { '--panel-height-preferred': `${height}px` }),
  } as CSSProperties

  function save(next: number) {
    setSaved({ key, height: next })
    try { sessionStorage.setItem(key, String(next)) } catch { /* 仅当前页 */ }
  }

  function cancel() {
    gesture.current = null
    setDragging(false)
    setPreview(undefined)
  }

  useEffect(() => {
    if (!open && gesture.current) cancel()
  }, [open])
  useEffect(() => {
    if (!dragging) return
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || !gesture.current) return
      event.preventDefault()
      event.stopPropagation()
      cancel()
      // 保留捕获直到松手，取消手势也不能把这次点击交给下面的盘面。
    }
    document.addEventListener('keydown', onEscape, true)
    return () => document.removeEventListener('keydown', onEscape, true)
  }, [dragging])

  const handle = {
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      event.stopPropagation()
      if (event.button !== 0 || gesture.current || !panelRef.current) return
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      const height = panelRef.current.getBoundingClientRect().height
      gesture.current = { id: event.pointerId, y: event.clientY, height }
      setPreview(height)
      setDragging(true)
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      const start = gesture.current
      if (start?.id !== event.pointerId) return
      event.stopPropagation()
      setPreview(resizedPanelHeight(panel, start.height, event.clientY - start.y, window.innerHeight))
    },
    onPointerUp(event: PointerEvent<HTMLDivElement>) {
      event.stopPropagation()
      const start = gesture.current
      if (start?.id !== event.pointerId) return
      if (event.clientY !== start.y) save(resizedPanelHeight(panel, start.height, event.clientY - start.y, window.innerHeight))
      cancel()
      // 让浏览器在 pointerup 后自动释放；本次合成点击仍以捕获柄为目标。
    },
    onLostPointerCapture(event: PointerEvent<HTMLDivElement>) {
      if (gesture.current?.id === event.pointerId) cancel()
    },
    onPointerCancel(event: PointerEvent<HTMLDivElement>) {
      event.stopPropagation()
      if (gesture.current?.id === event.pointerId) cancel()
    },
    onClick(event: MouseEvent<HTMLDivElement>) { event.stopPropagation() },
    onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
      if (gesture.current || !panelRef.current || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      event.stopPropagation()
      const { min, max } = panelHeightLimits(panel, window.innerHeight)
      const current = panelRef.current.getBoundingClientRect().height
      save(event.key === 'Home' ? min : event.key === 'End' ? max
        : resizedPanelHeight(panel, current, event.key === 'ArrowUp' ? -step : step, window.innerHeight))
    },
  }
  return { panelRef, handle, style, dragging, isDragging: () => gesture.current !== null }
}
