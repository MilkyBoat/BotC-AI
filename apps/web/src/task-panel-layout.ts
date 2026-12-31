export type PanelSize = { width: number; height: number }
export type PanelPosition = { x: number; y: number }
export type PanelRect = PanelSize & PanelPosition
export type PanelLayout = Partial<PanelRect>
export type PanelHandle = 'move' | 'width' | 'height' | 'corner'

type LayoutStorage = Pick<Storage, 'getItem' | 'setItem'>

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

// 未移动的轴继续跟随盘面中心；暂时被视口挤压的尺寸不写回记忆。
export function fitPanel(layout: PanelLayout, natural: PanelSize, viewport: PanelSize): PanelLayout & PanelSize {
  const width = clamp(layout.width ?? natural.width, Math.min(natural.width, viewport.width), viewport.width)
  const height = clamp(layout.height ?? natural.height, Math.min(natural.height, viewport.height), viewport.height)
  return {
    width, height,
    ...(layout.x === undefined ? {} : { x: clamp(layout.x, 0, viewport.width - width) }),
    ...(layout.y === undefined ? {} : { y: clamp(layout.y, 0, viewport.height - height) }),
  }
}

export function adjustPanel(layout: PanelLayout, start: PanelRect, handle: PanelHandle, delta: PanelPosition,
  natural: PanelSize, viewport: PanelSize): PanelLayout {
  if (handle === 'move') {
    const x = clamp(start.x + delta.x, 0, Math.max(0, viewport.width - start.width))
    const y = clamp(start.y + delta.y, 0, Math.max(0, viewport.height - start.height))
    if (x === start.x && y === start.y) return layout
    return { ...layout, x, y }
  }
  const width = handle === 'height' ? start.width
    : clamp(start.width + delta.x, Math.min(natural.width, viewport.width), viewport.width)
  const height = handle === 'width' ? start.height
    : clamp(start.height + delta.y, Math.min(natural.height, viewport.height), viewport.height)
  if (width === start.width && height === start.height) return layout
  return {
    ...layout,
    ...(width === start.width ? {} : { width, x: Math.min(start.x, viewport.width - width) }),
    ...(height === start.height ? {} : { height, y: Math.min(start.y, viewport.height - height) }),
  }
}

export function taskPanelKey(room: string, role: string, seat: number | null, epoch: number) {
  return `botc:task-panel:${JSON.stringify([room, role, seat, epoch])}`
}

export function readPanelLayout(storage: LayoutStorage, key: string): PanelLayout {
  try {
    const raw = storage.getItem(key)
    if (raw === null) return {}
    const data = JSON.parse(raw) as PanelLayout | null
    const layout: PanelLayout = {}
    for (const axis of ['x', 'y', 'width', 'height'] as const) {
      const value = data?.[axis]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) layout[axis] = value
    }
    return layout
  } catch { return {} }
}

export function savePanelLayout(storage: LayoutStorage, key: string, { x, y, width, height }: PanelLayout) {
  try { storage.setItem(key, JSON.stringify({ x, y, width, height })) }
  catch { /* 禁用存储时仍可在当前页面调整。 */ }
}
