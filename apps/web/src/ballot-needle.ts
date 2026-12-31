/** 同一提名从目标下席起顺时针，目标最后。按盘面席位计算连续角度，不推算计票席。 */
export function ballotNeedleAngle(seats: readonly number[], current: number, target: number | null): number | null {
  const index = seats.indexOf(current)
  if (index < 0) return null
  const targetIndex = target === null ? -1 : seats.indexOf(target)
  // 跨盘面零度继续向前转一圈内的余量，避免 CSS 从 324° 反向回 0°。
  return (index <= targetIndex ? index + seats.length : index) * 360 / seats.length
}
