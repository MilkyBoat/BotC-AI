export interface RingRoleInput {
  name: string
  tokens: number
}

export interface RingTokenPosition {
  index: number
  layer: number
  delta: number
  x: number
  y: number
  r: number
}

export interface RingSeatLayout {
  seat: number
  theta: number
  sx: number
  sy: number
  tokens: RingTokenPosition[]
}

export interface RingLayout {
  fits: boolean
  T: number
  R: number
  r_t: number
  cx: number
  cy: number
  S: number
  maxExtent: number
  plateW: number
  plateH: number
  nameFont: number
  padX: number
  padY: number
  seats: RingSeatLayout[]
}

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v))

/** 与设计演示相同的正圆布局：先保圆牌和标记比例，再整体收缩，仍不够时降低标记比例。 */
export function layoutRing(width: number, height: number, tokenBase: number, roles: readonly RingRoleInput[]): RingLayout {
  const W = width, H = height, N = Math.max(1, roles.length || 1)
  const sideSafe = 18, topSafe = 50, bottomSafe = 64
  const halfW = Math.max(120, (W - 2 * sideSafe) / 2)
  const halfH = Math.max(120, (H - topSafe - bottomSafe) / 2)
  const S = Math.min(halfW, halfH)
  const cx = W / 2, cy = (H + topSafe - bottomSafe) / 2
  const T0 = Math.max(20, tokenBase)
  const tokenLists = Array.from({ length: N }, (_, i) => roles[i]?.tokens ?? 0)
  const textW = (str: string, font: number) => {
    let w = 0
    const chars = Array.from(str)
    chars.forEach(ch => { w += ch.charCodeAt(0) > 0x2e80 ? font : font * 0.58 })
    return w + Math.max(0, chars.length - 1) * font * 0.06
  }
  const maxTextW = Math.max(2, ...roles.map(r => textW(r.name, 1)))
  const metricsFor = (T: number, ratio: number) => {
    const nameFont = clamp(T * 0.145, 9, 16)
    const padX = clamp(T * 0.08, 3, 10)
    const padY = clamp(T * 0.025, 1.5, 4)
    const plateW = maxTextW * nameFont + 2 * padX + 2
    const plateH = nameFont * 1.2 + 2 * padY + 2
    const seatGap = Math.max(7, T * 0.07)
    const chordNeed = Math.max(T, plateW) + seatGap
    const Rmin = N > 1 ? chordNeed / (2 * Math.sin(Math.PI / N)) : T / 2 + 6
    return { nameFont, padX, padY, plateW, plateH, Rmin, r_t: T * ratio }
  }
  const layoutFor = (T: number, R: number, ratio: number): RingLayout => {
    const m = metricsFor(T, ratio)
    const r_t = m.r_t
    const gapRad = Math.max(4, r_t * 0.14)
    const gapToken = Math.max(3.5, r_t * 0.12)
    const m_b = Math.max(2.5, r_t * 0.08)
    const layerGap = 2 * r_t + gapToken
    const seats: RingSeatLayout[] = [], plates: { x1: number; x2: number; y1: number; y2: number }[] = []
    let fits = true
    const maxExtent0 = R + T / 2
    if (maxExtent0 > S + 0.01) fits = false
    for (let i = 0; i < N; i++) {
      const th = (-90 + i * 360 / N) * Math.PI / 180
      const px = cx + R * Math.cos(th), py = cy + R * Math.sin(th)
      plates.push({ x1: px - m.plateW / 2, x2: px + m.plateW / 2, y1: py + T / 2 - 2, y2: py + T / 2 - 1 + m.plateH })
    }
    const rectsOverlap = (a: typeof plates[number], b: typeof plates[number]) =>
      a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2
    for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) if (rectsOverlap(plates[i]!, plates[j]!)) fits = false
    const circleRectDist = (x: number, y: number, r: number, rc: typeof plates[number]) => {
      const dx = x < rc.x1 ? rc.x1 - x : (x > rc.x2 ? x - rc.x2 : 0)
      const dy = y < rc.y1 ? rc.y1 - y : (y > rc.y2 ? y - rc.y2 : 0)
      return Math.hypot(dx, dy) - r
    }
    for (let i = 0; i < N; i++) {
      const th = (-90 + i * 360 / N) * Math.PI / 180
      const sx = cx + R * Math.cos(th), sy = cy + R * Math.sin(th)
      for (let j = 0; j < N; j++) if (j !== i && circleRectDist(sx, sy, T / 2, plates[j]!) < 0) fits = false
    }
    let maxExtent = maxExtent0
    const thetaOf = (i: number) => (-90 + i * 360 / N) * Math.PI / 180
    for (let i = 0; i < N; i++) {
      const theta = thetaOf(i)
      const sx = cx + R * Math.cos(theta), sy = cy + R * Math.sin(theta)
      const rec: RingSeatLayout = { seat: i, theta, sx, sy, tokens: [] }
      const count = tokenLists[i]!
      if (count) {
        const baseD = R + T / 2 + r_t + gapRad
        const stepAt = (d: number) => 2 * Math.asin(Math.min(1, (r_t + gapToken / 2) / d))
        const kMax = (d: number) => {
          if ((r_t + m_b) / d >= 1) return 0
          const a = Math.PI / N - Math.asin((r_t + m_b) / d)
          if (a <= 0) return 0
          const step = stepAt(d)
          if (step <= 0) return 1
          return Math.max(1, Math.floor(2 * a / step + 1e-9) + 1)
        }
        const slotsFor = (d: number, k: number) => {
          if (k <= 1) return [0]
          return Array.from({ length: k }, (_, j) => (j - (k - 1) / 2) * stepAt(d))
        }
        const clearOfPlates = (d: number, delta: number) => {
          const a = theta + delta
          const tx = cx + d * Math.cos(a), ty = cy + d * Math.sin(a)
          for (let q = 0; q < N; q++) if (circleRectDist(tx, ty, r_t, plates[q]!) < 1.5) return false
          return true
        }
        let d0 = baseD, found = false
        for (let d = baseD; d <= S - r_t + 0.01; d += 1) {
          const k = kMax(d)
          if (k < 1) continue
          if (slotsFor(d, k).every(dl => clearOfPlates(d, dl))) { d0 = d; found = true; break }
        }
        if (!found) { fits = false; d0 = baseD }
        let remaining = count, layer = 0, d = d0
        while (remaining > 0 && layer < 80) {
          const k = Math.max(1, kMax(d))
          const take = Math.min(k, remaining)
          const step = take > 1 ? stepAt(d) : 0
          for (let j = 0; j < take; j++) {
            const delta = take === 1 ? 0 : (j - (take - 1) / 2) * step
            const ang = theta + delta
            const tx = cx + d * Math.cos(ang), ty = cy + d * Math.sin(ang)
            rec.tokens.push({ index: rec.tokens.length, layer, delta, x: tx, y: ty, r: r_t })
            if (d + r_t > S + 0.01) fits = false
            if (!clearOfPlates(d, delta)) fits = false
            if (Math.hypot(tx - sx, ty - sy) < r_t + T / 2 + 1) fits = false
            for (let q = 0; q < N; q++) {
              if (q === i) continue
              const qx = cx + R * Math.cos(thetaOf(q)), qy = cy + R * Math.sin(thetaOf(q))
              if (Math.hypot(tx - qx, ty - qy) < r_t + T / 2 + 1) fits = false
            }
          }
          remaining -= take
          layer++
          d = d0 + layer * layerGap
          if (d + r_t > S + 0.01 && remaining > 0) fits = false
        }
        if (remaining > 0) fits = false
        const last = rec.tokens[rec.tokens.length - 1]
        if (last) maxExtent = Math.max(maxExtent, Math.hypot(last.x - cx, last.y - cy) + r_t)
        for (let a = 0; a < rec.tokens.length && fits; a++) {
          for (let b = a + 1; b < rec.tokens.length; b++) {
            const A = rec.tokens[a]!, B = rec.tokens[b]!
            if (Math.hypot(A.x - B.x, A.y - B.y) < 2 * r_t + 1.5) { fits = false; break }
          }
        }
      }
      seats.push(rec)
    }
    if (maxExtent > S + 0.01) fits = false
    return { fits, T, R, r_t, cx, cy, S, maxExtent, plateW: m.plateW, plateH: m.plateH,
      nameFont: m.nameFont, padX: m.padX, padY: m.padY, seats }
  }
  const bestForT = (T: number, ratio: number): RingLayout => {
    const m = metricsFor(T, ratio)
    const Rmax = Math.max(m.Rmin, S - T / 2 - 2)
    const step = Math.max(1.5, T * 0.012)
    let fallback: RingLayout | null = null
    for (let R = m.Rmin; R <= Rmax + 0.01; R += step) {
      const lay = layoutFor(T, R, ratio)
      if (lay.fits) return lay
      if (!fallback) fallback = lay
    }
    const layMax = layoutFor(T, Rmax, ratio)
    return layMax.fits ? layMax : fallback!
  }
  let best: RingLayout | null = null
  for (const ratio of [0.375, 0.34, 0.31, 0.28, 0.25, 0.22, 0.19]) {
    const lay0 = bestForT(T0, ratio)
    if (lay0.fits) { best = lay0; break }
    let lo = Math.max(30, T0 * 0.46), hi = T0
    let loLay: RingLayout | null = null
    const fitAt = (T: number) => {
      const lay = bestForT(T, ratio)
      if (lay.fits) { loLay = lay; return true }
      return false
    }
    if (!fitAt(lo)) continue
    for (let it = 0; it < 12; it++) {
      const mid = (lo + hi) / 2
      if (fitAt(mid)) lo = mid; else hi = mid
    }
    best = loLay ?? bestForT(lo, ratio)
    break
  }
  return best ?? bestForT(T0, 0.375)
}
