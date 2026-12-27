const laterNight = /(?:每个夜晚|每个晚上|每晚|每夜|在夜晚(?:时)?|\b(?:each|every|at) night)\s*(?:\\)?[＊*](?![＊*])/i
const separateFirstNight = /(?:^|[。；;.!?\n])\s*(?:在\s*)?(?:你(?:的)?\s*)?(?:首夜|首个夜晚|第一个夜晚)[，,：:]|\bon (?:your|the) first night\s*[,;:]/i

/** 星号只修饰前面的夜间频率，角色可以另外有明确的首夜条款。 */
export function readRoleTiming(ability: unknown) {
  const text = typeof ability === 'string' ? ability : ''
  const laterNightsOnly = laterNight.test(text)
  return { laterNightsOnly, skipGlobalFirstNight: laterNightsOnly && !separateFirstNight.test(text) }
}
