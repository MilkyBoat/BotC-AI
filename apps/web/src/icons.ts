// 设计演示中的纯视觉图标素材，不含角色规则或剧本数据。
export const roleEmblems: Record<string, string> = {
  占卜师: '<path d="M27 60Q60 34 93 60Q60 86 27 60Z"/><circle cx="60" cy="60" r="11"/><circle cx="60" cy="60" r="4" fill="#513d28" stroke="none"/><path d="M60 31v-7M44 38l-5-6M76 38l5-6"/>',
  洗衣妇: '<path d="M31 55q7-8 14 0t14 0 14 0 12 0M31 68q7-8 14 0t14 0 14 0 12 0"/><path d="M60 34c-5 7-8 11-8 15a8 8 0 0016 0c0-4-3-8-8-15Z"/>',
  僧侣: '<path d="M41 80q5-13 6-24 3-17 13-17t13 17q1 11 6 24Z"/><circle cx="60" cy="35" r="4"/><path d="M60 80v7M50 87h20"/>',
  杀手: '<path d="M60 29l6 31-6 8-6-8z"/><path d="M43 65h34M60 68v19"/><circle cx="60" cy="90" r="3"/>',
  镇长: '<path d="M36 78q6-20 16-27M84 78q-6-20-16-27"/><circle cx="60" cy="43" r="9"/><path d="M60 52v25M49 64h22M50 80h20"/>',
  管家: '<circle cx="41" cy="60" r="9"/><path d="M50 60h34M74 60v8M82 60v6"/>',
  投毒者: '<path d="M54 32h12M56 32v13L40 79q-2 6 5 6h30q7 0 5-6L64 45V32"/><path d="M47 67h26"/><circle cx="57" cy="59" r="2"/><circle cx="64" cy="53" r="1.4"/>',
  间谍: '<path d="M28 50q14-9 32-4 18-5 32 4-5 20-17 20-8 0-15-10-7 10-15 10-12 0-17-20Z"/><circle cx="45" cy="56" r="3"/><circle cx="75" cy="56" r="3"/><path d="M60 46v-8"/>',
  小恶魔: '<path d="M38 42l-10-15 19 9M82 42l10-15-19 9"/><path d="M38 45q22-14 44 0v12q0 18-22 24-22-6-22-24Z"/><path d="M48 57h7M65 57h7M54 70l6 4 6-4"/>',
  厨师: '<path d="M38 52q-12-3-10-14 2-12 16-11 5-9 16-9t16 9q14-1 16 11 2 11-10 14v15H38Z"/><path d="M38 67h44M42 74h36"/>',
  共情者: '<path d="M60 83S31 66 31 46q0-14 14-14 10 0 15 10 5-10 15-10 14 0 14 14 0 20-29 37Z"/><path d="M48 53q12 5 24 0"/>',
  送葬者: '<path d="M60 30v55M43 48h34"/><path d="M42 70q-12 0-12 9t14 7q14-2 16-16M78 70q12 0 12 9t-14 7q-14-2-16-16"/>',
  贞洁者: '<path d="M60 28l24 9v20q0 21-24 31-24-10-24-31V37Z"/><path d="M60 42v24M48 54h24"/>',
  酒鬼: '<path d="M52 29h16v10l8 32q2 8-6 8H50q-8 0-6-8l8-32Z"/><path d="M48 61h24M54 73h12"/>',
  月蚀: '<path d="M68 30a28 28 0 100 54 23 23 0 010-54Z"/><circle cx="78" cy="48" r="3" fill="#513d28" stroke="none"/>',
  无面钟: '<path d="M44 76q5-13 6-22 3-16 10-16t10 16q1 9 6 22Z"/><circle cx="60" cy="34" r="3"/><path d="M60 76v8M50 86h20M53 49h14"/>',
  守夜人: '<path d="M50 35h20M54 35v12l-11 22q-2 5 4 5h26q6 0 4-5L66 47V35"/><path d="M60 56q6 6 0 12-6-6 0-12Z"/>',
  灰烬冠: '<path d="M37 72l-4-32 15 12 12-20 12 20 15-12-4 32Z"/><path d="M38 79h44"/><circle cx="60" cy="55" r="3"/>',
  渡鸦契: '<path d="M35 66q16-3 24-18 6-11 18-13-2 10-7 15 8 3 12 9-12 1-19 6-8 7-20 8l-9 6z"/><circle cx="70" cy="43" r="1.6" fill="#513d28" stroke="none"/>',
  静默潮: '<path d="M29 54q8-10 16 0t16 0 16 0 16 0M29 68q8-10 16 0t16 0 16 0 16 0"/><path d="M60 31v10M54 36h12"/>',
}

export const fallbackEmblem = '<circle cx="60" cy="60" r="18"/><path d="M60 42v36M42 60h36"/>'

export const quickIconUrls = {
  good: 'https://oss.gstonegames.com/data_file/clocktower/web/icons/good.png',
  evil: 'https://oss.gstonegames.com/data_file/clocktower/web/icons/evil.png',
}

export const fallbackDisc = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><circle cx="60" cy="60" r="56" fill="#d9c59f" stroke="#4a3522" stroke-width="2"/><circle cx="60" cy="60" r="46" fill="none" stroke="#7c6544" stroke-width="1.2" stroke-dasharray="3 4"/><path d="M44 58l6 6 10-13" fill="none" stroke="#4f3b27" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>')

const iconPaths = {
  book: '<path d="M4 5.5c2.5-1 5-.8 8 .7 3-1.5 5.5-1.7 8-.7V19c-2.5-1-5-.8-8 .7-3-1.5-5.5-1.7-8-.7Z"/><path d="M12 6.2v13.5"/>',
  invite: '<path d="M10 14a4 4 0 005.7 0l2.8-2.8a4 4 0 00-5.7-5.7L12 6.3"/><path d="M14 10a4 4 0 00-5.7 0l-2.8 2.8a4 4 0 005.7 5.7l.8-.8"/>',
  seat: '<circle cx="12" cy="8" r="3.2"/><path d="M5 19c.5-3.7 2.8-5.6 7-5.6s6.5 1.9 7 5.6"/>',
  exit: '<path d="M10 5H5v14h5M13 8l4 4-4 4M17 12H9"/>',
  link: '<path d="M10 14a4 4 0 005.7 0l2.8-2.8a4 4 0 00-5.7-5.7L12 6.3"/><path d="M14 10a4 4 0 00-5.7 0l-2.8 2.8a4 4 0 005.7 5.7l.8-.8"/>',
  search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="M15 15l4.5 4.5"/>',
  sun: '<circle cx="12" cy="12" r="3.6"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4"/>',
  image: '<rect x="4" y="5.5" width="16" height="13" rx="1.5"/><path d="M4 15l4.5-4 4 3.5L16 11l4 4"/><circle cx="9" cy="9.5" r="1.2"/>',
  motion: '<path d="M5 12h3M10 12h4M17 12h2"/><circle cx="8.5" cy="12" r="1.6"/><circle cx="15.5" cy="12" r="1.6"/>',
  bell: '<path d="M5.5 17.5h13M7.2 17.5c0-5.2 1.2-9.3 4.8-9.3s4.8 4.1 4.8 9.3M12 8.2V5.8"/><circle cx="12" cy="4.6" r="1.1"/>',
  send: '<path d="M4 12l15-7-4.5 14-3.2-5.6z"/><path d="M11.3 13.4L19 5"/>',
  chat: '<path d="M4 5.5h16v11H10l-4.5 3v-3H4z"/><path d="M8 9.5h8M8 12.8h5"/>',
  person: '<circle cx="12" cy="8.4" r="3.2"/><path d="M5.5 19c0-3.2 2.6-5.3 6.5-5.3s6.5 2.1 6.5 5.3"/>',
  clock: '<circle cx="12" cy="12" r="8.2"/><path d="M12 7.4V12l3.2 2"/>',
  trash: '<path d="M4 6h16M9 6V3.5h6V6m3 0-.9 14H6.9L6 6m4 4v6m4-6v6"/>',
  gear: '<circle cx="12" cy="12" r="3.1"/><path d="M12 2.8v2.1M12 19.1v2.1M2.8 12h2.1M19.1 12h2.1M5.5 5.5l1.5 1.5M17 17l1.5 1.5M18.5 5.5L17 7M7 17l-1.5 1.5"/><circle cx="12" cy="12" r="6.3"/>',
  absent: '<path d="M4 12c2.2-3.8 5-5.7 8-5.7s5.8 1.9 8 5.7c-2.2 3.8-5 5.7-8 5.7S6.2 15.8 4 12Z"/><circle cx="12" cy="12" r="2.5"/><path d="M5 4l3 3M19 4l-3 3"/>',
  legend: '<path d="M4 17.5h16M5.5 15L4 7l4.5 3L12 5l3.5 5L20 7l-1.5 8z"/><circle cx="12" cy="18" r="1"/>',
  bookmark: '<path d="M6 4h12v16l-6-4-6 4z"/><path d="M9 8h6M9 11h4"/>',
  voice: '<rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0013 0M12 18v3M8.5 21h7"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  check: '<path d="M5 12l5 5L19 7"/>',
  cloud: '<path d="M4 5.5c2.5-1 5-.8 8 .7 3-1.5 5.5-1.7 8-.7V19c-2.5-1-5-.8-8 .7-3-1.5-5.5-1.7-8-.7Z"/><path d="M12 6.2v13.5"/>',
} as const

export function icon(name: keyof typeof iconPaths, className = ''): string {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"${className ? ` class="${className}"` : ''}>${iconPaths[name]}</svg>`
}

export function emblemMarkup(name: string): string {
  return `<svg viewBox="0 0 120 120" aria-hidden="true"><use href="#disc"/><g fill="none" stroke="#4f3b27" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" opacity=".72">${roleEmblems[name] ?? fallbackEmblem}</g></svg>`
}

export const roleIconNames = Object.keys(roleEmblems)
