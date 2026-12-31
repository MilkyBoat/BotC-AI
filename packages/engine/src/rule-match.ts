import type { Receipt, Rejection } from '../../contracts/src/index.ts'
import { isRuleId, maxRuleGuesses, parseRuleCommand, ruleWindowAcceptsGuesses, ruleWindowChoices, ruleWindowInput } from '../../contracts/src/rules.ts'
import type { RuleActor, RuleAudience, RuleDayPhase, RuleEvent, RuleView, RuleViewer, RuleWindow } from '../../contracts/src/rules.ts'
import { assessRuleCoverage } from './rule-module.ts'
import type { RuleCoverageReport, RuleMatchConfig, RuleModule, RuleResolution, RuleTransition } from './rule-module.ts'

type StoredRuleEvent = { audience: RuleAudience; data: RuleEvent; at: number }
const ruleOps = new Set(['mark', 'effect', 'remove', 'ability', 'role', 'alignment', 'perceived', 'wake', 'kill', 'revive', 'death', 'suppressDeaths', 'vote', 'nomination', 'schedule', 'holdWin', 'win', 'ask', 'message'])

function projectRuleEvents(
  log: readonly StoredRuleEvent[],
  viewer: RuleViewer | null,
  after = 0,
): { events: { cursor: number; data: RuleEvent; at: number }[]; cursor: number } {
  const events: { cursor: number; data: RuleEvent; at: number }[] = []
  let cursor = 0
  for (const item of log) {
    if (item.audience !== 'public' && (viewer === null || !item.audience.includes(viewer))) continue
    cursor++
    if (cursor > after) events.push({ cursor, data: structuredClone(item.data), at: item.at })
  }
  return { cursor, events }
}

export type RuleMatchStart<State> =
  | { ok: false; coverage: RuleCoverageReport }
  | { ok: true; coverage: RuleCoverageReport; match: RuleMatch<State> }

/** In-memory authority for one match. The caller supplies authenticated actors and serializes access. */
export class RuleMatch<State> {
  #seats: Set<number>
  #resolve: RuleModule<State>['resolve']
  #adjudicate: RuleModule<State>['adjudicate']
  #intervene: RuleModule<State>['intervene']
  #grimoire: RuleModule<State>['grimoire']
  #daySummary: RuleModule<State>['daySummary']
  #reanchorDay: RuleModule<State>['reanchorDay']
  #beginDayPhase: RuleModule<State>['beginDayPhase']
  #state: State
  #windows = new Map<string, RuleWindow>()
  #usedWindows = new Set<string>()
  #events: StoredRuleEvent[] = []
  #epochs = new Map<RuleViewer, number>()
  #receipts = new Map<string, string>()
  #lastTime: number
  #expiryHold: ((window: RuleWindow) => boolean) | undefined

  private constructor(config: RuleMatchConfig<State> & { module: RuleModule<State> }, now: number) {
    const { module, script, seats } = config
    this.#seats = new Set(seats)
    this.#resolve = module.resolve.bind(module)
    this.#adjudicate = module.adjudicate?.bind(module)
    this.#intervene = module.intervene?.bind(module)
    this.#grimoire = module.grimoire?.bind(module)
    this.#daySummary = module.daySummary?.bind(module)
    this.#reanchorDay = module.reanchorDay?.bind(module)
    this.#beginDayPhase = module.beginDayPhase?.bind(module)
    const initial = structuredClone(module.initialize(structuredClone({ script, seats, ...(config.controllers ? { controllers: config.controllers } : {}) }), now))
    this.#state = initial.state
    this.#lastTime = now
    this.#commit(initial, now)
  }

  static start<State>(config: RuleMatchConfig<State>, now: number): RuleMatchStart<State> {
    const { binding, module, script, seats, controllers } = config
    const setup = structuredClone({ script, seats, ...(controllers ? { controllers } : {}) })
    const coverage = assessRuleCoverage({ ...setup, module, binding })
    if ((!coverage.automatic && !coverage.playable) || !module) return { ok: false, coverage }
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('规则对局的开始时间无效')
    return { ok: true, coverage, match: new RuleMatch({ ...setup, module, binding }, now) }
  }

  #isViewer(actor: RuleActor): actor is RuleViewer {
    return actor === 'moderator' || (typeof actor === 'number' && this.#seats.has(actor))
  }

  #epoch(actor: RuleActor) {
    return actor === 'system' ? 0 : this.#epochs.get(actor) ?? 0
  }

  /** The trusted session layer calls this after revoking the previous controller. */
  replaceControl(viewer: RuleViewer): number {
    if (!this.#isViewer(viewer)) throw new Error('规则视角无效')
    const epoch = this.#epoch(viewer) + 1
    this.#epochs.set(viewer, epoch)
    return epoch
  }

  /** 房间层可用单一闸门暂缓特定窗口到期，并仍由本引擎结算其余窗口。 */
  setExpiryHold(hold?: (window: RuleWindow) => boolean): void {
    this.#expiryHold = hold
  }

  #isHeld(window: RuleWindow): boolean {
    return Boolean(this.#expiryHold?.(window))
  }

  #eligibleWindow(): RuleWindow | undefined {
    let earliest: RuleWindow | undefined
    for (const window of this.#windows.values()) {
      if (window.intent === 'ballot-intent') continue
      if (this.#expiryHold?.(window)) continue
      if (!earliest || window.expiresAt < earliest.expiresAt) earliest = window
    }
    return earliest
  }

  #earliestWindow(): RuleWindow | undefined {
    let earliest: RuleWindow | undefined
    for (const window of this.#windows.values()) {
      if (window.intent === 'ballot-intent') continue
      if (!earliest || window.expiresAt < earliest.expiresAt) earliest = window
    }
    return earliest
  }

  /** Only the server scheduler reads the deadline across all viewers. */
  get nextDeadline(): number | null {
    return this.#eligibleWindow()?.expiresAt ?? null
  }

  /** 服务端调度器读取最早到期窗口，用于区分提名超时与其他行动窗口。 */
  get pendingWindow(): RuleWindow | null {
    const window = [...this.#windows.values()].filter(item => !item.timer && item.intent !== 'ballot-intent').sort((a, b) => a.expiresAt - b.expiresAt)[0]
    return window ? structuredClone(window) : null
  }

  /** 只供可信房间层确认某个已结束窗口是主动选择还是超时。 */
  lastChoice(windowId: string): { candidateId: string | null; at: number } | null {
    for (let index = this.#events.length - 1; index >= 0; index--) {
      const { data } = this.#events[index]!
      if (data.type === 'rule.choice' && data.window.id === windowId) {
        return { candidateId: data.candidateId, at: data.at }
      }
    }
    return null
  }

  stop(now: number): boolean {
    if (this.#windows.size === 0 || !Number.isSafeInteger(now) || now < this.#lastTime) return false
    this.#windows.clear()
    this.#lastTime = now
    this.#events.push({ audience: 'public', data: { type: 'rule.effect', kind: 'game-stopped', data: null }, at: now })
    return true
  }

  #resolveWindow(resolution: RuleResolution, now: number, close = true) {
    const transition = structuredClone(this.#resolve(structuredClone(this.#state), structuredClone(resolution), now))
    this.#commit(transition, now, resolution, close ? resolution.window.id : '')
  }

  #advanceExpired(now: number) {
    let window = this.#eligibleWindow()
    while (window && now >= window.expiresAt) {
      this.#resolveWindow({ type: 'timeout', window }, now)
      window = this.#eligibleWindow()
    }
  }

  #commit(transition: RuleTransition<State>, now: number, resolution?: RuleResolution, closedWindowId = resolution?.window.id) {
    const windows = new Map<string, RuleWindow>()
    for (const window of transition.windows) {
      const old = this.#windows.get(window.id)
      if (!isRuleId(window.id) || !this.#isViewer(window.actor) || !Number.isSafeInteger(window.expiresAt) ||
          (window.timer !== undefined && window.timer !== true) ||
          (window.timer === true && (window.actor !== 'moderator' || window.speech !== undefined || window.intent !== undefined ||
            window.input !== undefined || window.visibility !== undefined)) ||
          (window.maxGuesses !== undefined && (!Number.isSafeInteger(window.maxGuesses) || window.maxGuesses <= 0 || window.maxGuesses > maxRuleGuesses)) ||
          (window.speech !== undefined && window.speech !== true) ||
          (window.input !== undefined && !['choose', 'speak', 'guess'].includes(window.input)) ||
          (window.visibility !== undefined && !['private', 'public'].includes(window.visibility)) ||
          (window.maxLength !== undefined && (!Number.isSafeInteger(window.maxLength) || window.maxLength <= 0 || window.maxLength > 100_000)) ||
          (window.intent !== undefined && !['open-nominations', 'nomination-turn', 'nomination-reason',
            'nomination-response', 'ballot-intent', 'ballot-confirm'].includes(window.intent)) ||
          (ruleWindowInput(window) === 'guess' &&
            (window.maxGuesses === undefined || window.guessSeats === undefined || window.guessRoles === undefined)) ||
          (window.guessSeats !== undefined && (!Array.isArray(window.guessSeats) || !window.guessSeats.every(isRuleId) || new Set(window.guessSeats).size !== window.guessSeats.length)) ||
          (window.guessRoles !== undefined && (!Array.isArray(window.guessRoles) || !window.guessRoles.every(isRuleId) || new Set(window.guessRoles).size !== window.guessRoles.length)) ||
          (window.dayPhase !== undefined && !['private', 'public'].includes(window.dayPhase)) ||
          (window.ballotId !== undefined && !isRuleId(window.ballotId)) ||
          windows.has(window.id) || window.id === closedWindowId ||
          (old ? old.actor !== window.actor ||
              (old.expiresAt > window.expiresAt && !(old.intent === 'ballot-intent' && window.intent === 'ballot-intent' &&
                old.ballotId !== undefined && old.ballotId === window.ballotId))
               : this.#usedWindows.has(window.id) || (window.expiresAt <= now && !this.#isHeld(window)))) {
        throw new Error('规则模块返回了无效或重复的行动窗口')
      }
      const candidateIds = new Set<string>()
      for (const candidate of window.candidates) {
        if (!isRuleId(candidate.id) || typeof candidate.label !== 'string' || !candidate.label.trim() ||
            candidateIds.has(candidate.id)) throw new Error('规则模块返回了无效或重复的候选')
        candidateIds.add(candidate.id)
      }
      if (window.adjudication && (window.actor !== 'moderator' || !this.#seats.has(window.adjudication.seat) ||
          !isRuleId(window.adjudication.roleId) || !isRuleId(window.adjudication.hook) ||
          typeof window.adjudication.rules !== 'string' || !window.adjudication.rules.trim() ||
          !Array.isArray(window.adjudication.reminders) ||
          !window.adjudication.reminders.every(reminder => typeof reminder === 'string') ||
          (window.adjudication.sources !== undefined &&
            (!Array.isArray(window.adjudication.sources) || !window.adjudication.sources.every(isRuleId))) ||
          (window.adjudication.allowedOps !== undefined &&
            (!Array.isArray(window.adjudication.allowedOps) || !window.adjudication.allowedOps.every(op => ruleOps.has(op as never)))) ||
          (window.adjudication.constraints !== undefined &&
            (!Array.isArray(window.adjudication.constraints) ||
              !window.adjudication.constraints.every(item => typeof item === 'string' && item.trim()))))) {
        throw new Error('规则模块返回了无效的主持裁定窗口')
      }
      if (!candidateIds.size && !window.adjudication) throw new Error('规则行动窗口缺少候选')
      windows.set(window.id, window)
    }

    for (const { audience, data } of transition.events) {
      if (data.type !== 'rule.effect' || !isRuleId(data.kind) ||
          (audience !== 'public' && (!Array.isArray(audience) || audience.length === 0 ||
            ![...audience].every(viewer => this.#isViewer(viewer))))) {
        throw new Error('规则模块事件缺少有效类型或受众')
      }
    }

    this.#state = transition.state
    this.#windows = windows
    this.#lastTime = now
    for (const id of windows.keys()) this.#usedWindows.add(id)
    if (resolution && !resolution.window.timer) {
      this.#events.push({
        audience: [resolution.window.actor],
        at: now,
        data: {
          type: 'rule.choice',
          window: resolution.window,
          candidateId: resolution.type === 'choice' ? resolution.candidateId : null,
          at: now,
          ...(resolution.type === 'speech' ? { text: resolution.text } : {}),
          ...(resolution.type === 'guesses' ? { guesses: resolution.guesses } : {}),
        },
      })
    }
    for (const event of transition.events) this.#events.push({ audience: event.audience, data: event.data, at: now })
  }

  dispatch(actor: RuleActor, input: unknown, now: number): Receipt {
    const command = parseRuleCommand(input)
    const requestId = command?.requestId ?? ''
    const reject = (code: Rejection): Receipt => ({ ok: false, requestId, code })
    if (!command) return reject('INVALID_COMMAND')
    if (actor !== 'system' && !this.#isViewer(actor)) return reject('INVALID_ACTOR')
    if (command.epoch !== this.#epoch(actor)) return reject('STALE_CONTROL')
    const key = `${actor}:${command.epoch}:${requestId}`
    const payload = JSON.stringify(command.action)
    const previous = this.#receipts.get(key)
    if (previous !== undefined) {
      return previous === payload ? { ok: true, requestId, replayed: true } : reject('REQUEST_CONFLICT')
    }
    if (!Number.isSafeInteger(now) || now < this.#lastTime) return reject('INVALID_COMMAND')

    if (command.action.type === 'tick') {
      const window = actor === 'system' ? this.#earliestWindow() : undefined
      if (!window || now < window.expiresAt) return reject('NOT_ALLOWED')
      this.#advanceExpired(now)
    } else if (command.action.type === 'rule.guess') {
      const { windowId, guesses } = command.action
      const window = this.#windows.get(windowId)
      if (!window || window.timer || window.actor !== actor || window.adjudication) return reject('NOT_ALLOWED')
      if (ruleWindowInput(window) !== 'guess') return reject('NOT_ALLOWED')
      if (now >= window.expiresAt && !this.#isHeld(window)) return reject('EXPIRED')
      this.#advanceExpired(now)
      const activeWindow = this.#windows.get(windowId)
      if (!activeWindow || activeWindow.actor !== actor || activeWindow.adjudication ||
          ruleWindowInput(activeWindow) !== 'guess') return reject('NOT_ALLOWED')
      if (!ruleWindowAcceptsGuesses(activeWindow, guesses)) return reject('INVALID_COMMAND')
      this.#resolveWindow({ type: 'guesses', window: activeWindow, guesses }, now)
    } else if (command.action.type === 'rule.choose') {
      const { windowId, candidateId } = command.action
      const window = this.#windows.get(windowId)
      if (!window || window.timer || window.actor !== actor || window.adjudication) return reject('NOT_ALLOWED')
      const mutableBallot = window.intent === 'ballot-intent'
      if (!mutableBallot && now >= window.expiresAt && !this.#isHeld(window)) return reject('EXPIRED')
      this.#advanceExpired(now)
      const activeWindow = this.#windows.get(windowId)
      if (!activeWindow || activeWindow.actor !== actor || activeWindow.adjudication ||
          !ruleWindowChoices(activeWindow).some(candidate => candidate.id === candidateId)) return reject('NOT_ALLOWED')
      if (mutableBallot && now >= activeWindow.expiresAt) return reject('EXPIRED')
      this.#resolveWindow({ type: 'choice', window: activeWindow, candidateId }, now, activeWindow.intent !== 'ballot-intent')
    } else if (command.action.type === 'rule.speak') {
      const { windowId, text } = command.action
      const window = this.#windows.get(windowId)
      if (!window || window.timer || window.actor !== actor || window.adjudication || ruleWindowInput(window) !== 'speak') return reject('NOT_ALLOWED')
      if (now >= window.expiresAt && !this.#isHeld(window)) return reject('EXPIRED')
      this.#advanceExpired(now)
      const activeWindow = this.#windows.get(windowId)
      if (!activeWindow || activeWindow.actor !== actor || activeWindow.adjudication || ruleWindowInput(activeWindow) !== 'speak') {
        return reject('NOT_ALLOWED')
      }
      if (activeWindow.maxLength !== undefined && [...text].length > activeWindow.maxLength) return reject('INVALID_COMMAND')
      this.#resolveWindow({ type: 'speech', window: activeWindow, text }, now)
    } else {
      if (actor !== 'moderator') return reject('NOT_ALLOWED')
      const action = command.action
      if (action.type !== 'rule.adjudicate' && action.type !== 'rule.intervene') return reject('NOT_ALLOWED')
      const window = this.#windows.get(action.windowId)
      if (!window) return reject('NOT_ALLOWED')
      if (now >= window.expiresAt) return reject('EXPIRED')
      this.#advanceExpired(now)
      const activeWindow = this.#windows.get(action.windowId)
      if (!activeWindow) return reject('NOT_ALLOWED')
      let transition: RuleTransition<State> | null | undefined
      if (action.type === 'rule.adjudicate') {
        if (activeWindow.actor !== 'moderator' || !activeWindow.adjudication) return reject('NOT_ALLOWED')
        const allowedOps = activeWindow.adjudication.allowedOps
        if (action.ruling.tools.some(tool => allowedOps === undefined
          ? tool.op === 'suppressDeaths'
          : !allowedOps.includes(tool.op))) {
          return reject('NOT_ALLOWED')
        }
        const outcome = this.#adjudicate?.(structuredClone(this.#state), structuredClone(activeWindow),
          structuredClone(action.ruling), now)
        if (outcome && 'issue' in outcome) return { ok: false, requestId, code: 'NOT_ALLOWED', adjudication: outcome }
        transition = outcome
      } else {
        transition = this.#intervene?.(structuredClone(this.#state), structuredClone(activeWindow),
          action.sourceSeat, action.reason, now)
      }
      if (!transition) return reject('NOT_ALLOWED')
      this.#commit(structuredClone(transition), now, undefined, activeWindow.id)
    }
    this.#receipts.set(key, payload)
    return { ok: true, requestId, replayed: false }
  }

  /**
   * 机器尝试耗尽后替本席确认“未提交”：复用该窗口的超时结算路径，不产生玩家主动选择。
   * 只处理本席当前未完成窗口，不推进其它窗口或全局时钟；过期、已完成或非本人的窗口返回 false。
   */
  failWindow(actor: number | 'moderator', windowId: string, now: number): boolean {
    if (!Number.isSafeInteger(actor === 'moderator' ? 0 : actor) || !isRuleId(windowId) ||
        !Number.isSafeInteger(now) || now < this.#lastTime) return false
    const window = this.#windows.get(windowId)
    if (!window || window.actor !== actor) return false
    if (actor !== 'moderator' && window.adjudication) return false
    if (actor === 'moderator' && !window.adjudication) return false
    const mutableBallot = window.intent === 'ballot-intent'
    if (now >= window.expiresAt && !this.#isHeld(window)) return false
    this.#resolveWindow({ type: 'timeout', window, unsubmitted: true }, now, !mutableBallot)
    return true
  }

  /** 只从规则日志中读取向全桌公开的事件。 */
  publicView(now: number): Pick<RuleView, 'cursor' | 'events'> {
    if (!Number.isSafeInteger(now) || now < this.#lastTime) throw new Error('规则视图的查询时间无效')
    this.#advanceExpired(now)
    return projectRuleEvents(this.#events, null)
  }

  daySummary() {
    return this.#daySummary ? structuredClone(this.#daySummary(structuredClone(this.#state))) : undefined
  }

  /** 房间开放提名时重算白天计时；被暂缓的开日窗口同步换到新的提名截止。 */

  /** 进入白天的一个阶段；仅由可信房间层在阶段切换时调用。 */
  beginDayPhase(phase: RuleDayPhase, now: number): boolean {
    if (!Number.isSafeInteger(now) || now < this.#lastTime || !this.#beginDayPhase) return false
    this.#advanceExpired(now)
    const transition = this.#beginDayPhase(structuredClone(this.#state), phase, now)
    if (!transition) return false
    this.#commit(structuredClone(transition), now)
    return true
  }

  reanchorDay(now: number): number | null {
    if (!Number.isSafeInteger(now) || now < this.#lastTime) return null
    const deadline = this.#reanchorDay?.(this.#state, now) ?? null
    if (deadline === null) return null
    for (const [id, window] of this.#windows) {
      // 只把被房间暂缓的开日窗口同步到新截止；其他技能/裁定窗口保持原期限。
      if (this.#isHeld(window)) this.#windows.set(id, { ...window, expiresAt: deadline })
    }
    this.#lastTime = now
    return deadline
  }

  grimoireSnapshot() {
    return this.#grimoire ? structuredClone(this.#grimoire(structuredClone(this.#state))) : undefined
  }

  /**
   * 全部规则事件的只读审计条目（供本机开发者原样转发）：每条保留引擎内稳定游标、
   * 原事件受众与原始规则事件；只给规则事件自身带的时间，不为规则效果补时间。
   */
  auditLog(): { cursor: number; audience: RuleAudience; data: RuleEvent; at?: number }[] {
    return this.#events.map((item, index) => ({
      cursor: index + 1,
      audience: structuredClone(item.audience),
      data: structuredClone(item.data),
      ...(item.data.type === 'rule.choice' ? { at: item.data.at } : {}),
    }))
  }

  view(viewer: RuleViewer, now: number, after = 0): RuleView {
    if (!this.#isViewer(viewer)) throw new Error('规则视角无效')
    if (!Number.isSafeInteger(now) || now < this.#lastTime) throw new Error('规则视图的查询时间无效')
    this.#advanceExpired(now)
    const projection = projectRuleEvents(this.#events, viewer)
    const validAfter = Number.isSafeInteger(after) && after >= 0 && after <= projection.cursor ? after : 0
    const windows = [...this.#windows.values()].filter(window => !window.timer && window.actor === viewer && (window.intent === 'ballot-intent' || now < window.expiresAt || this.#isHeld(window)))
    const grimoire = viewer === 'moderator' ? this.grimoireSnapshot() : undefined
    return {
      viewer, epoch: this.#epoch(viewer), windows: structuredClone(windows), cursor: projection.cursor,
      events: projection.events.slice(validAfter),
      ...(grimoire === undefined ? {} : { grimoire }),
    }
  }
}
