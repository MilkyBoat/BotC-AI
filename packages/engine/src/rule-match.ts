import type { Receipt, Rejection } from '../../contracts/src/index.ts'
import { isRuleId, parseRuleCommand } from '../../contracts/src/rules.ts'
import type { RuleActor, RuleAudience, RuleEvent, RuleView, RuleViewer, RuleWindow } from '../../contracts/src/rules.ts'
import { projectEvents } from '../../visibility/src/events.ts'
import { assessRuleCoverage } from './rule-module.ts'
import type { RuleCoverageReport, RuleMatchConfig, RuleModule, RuleResolution, RuleTransition } from './rule-module.ts'

type StoredRuleEvent = { audience: RuleAudience; data: RuleEvent }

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
  #state: State
  #windows = new Map<string, RuleWindow>()
  #usedWindows = new Set<string>()
  #events: StoredRuleEvent[] = []
  #epochs = new Map<RuleViewer, number>()
  #receipts = new Map<string, string>()
  #lastTime: number

  private constructor(config: RuleMatchConfig<State> & { module: RuleModule<State> }, now: number) {
    const { module, script, seats } = config
    this.#seats = new Set(seats)
    this.#resolve = module.resolve.bind(module)
    this.#adjudicate = module.adjudicate?.bind(module)
    this.#intervene = module.intervene?.bind(module)
    this.#grimoire = module.grimoire?.bind(module)
    const initial = structuredClone(module.initialize(structuredClone({ script, seats }), now))
    this.#state = initial.state
    this.#lastTime = now
    this.#commit(initial, now)
  }

  static start<State>(config: RuleMatchConfig<State>, now: number): RuleMatchStart<State> {
    const { binding, module, script, seats } = config
    const setup = structuredClone({ script, seats })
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

  #earliestWindow(): RuleWindow | undefined {
    let earliest: RuleWindow | undefined
    for (const window of this.#windows.values()) {
      if (!earliest || window.expiresAt < earliest.expiresAt) earliest = window
    }
    return earliest
  }

  /** Only the server scheduler reads the deadline across all viewers. */
  get nextDeadline(): number | null {
    return this.#earliestWindow()?.expiresAt ?? null
  }

  stop(now: number): boolean {
    if (this.#windows.size === 0 || !Number.isSafeInteger(now) || now < this.#lastTime) return false
    this.#windows.clear()
    this.#lastTime = now
    this.#events.push({ audience: 'public', data: { type: 'rule.effect', kind: 'game-stopped', data: null } })
    return true
  }

  #resolveWindow(resolution: RuleResolution, now: number) {
    const transition = structuredClone(this.#resolve(structuredClone(this.#state), structuredClone(resolution), now))
    this.#commit(transition, now, resolution)
  }

  #advanceExpired(now: number) {
    let window = this.#earliestWindow()
    while (window && now >= window.expiresAt) {
      this.#resolveWindow({ type: 'timeout', window }, now)
      window = this.#earliestWindow()
    }
  }

  #commit(transition: RuleTransition<State>, now: number, resolution?: RuleResolution, closedWindowId = resolution?.window.id) {
    const windows = new Map<string, RuleWindow>()
    for (const window of transition.windows) {
      const old = this.#windows.get(window.id)
      if (!isRuleId(window.id) || !this.#isViewer(window.actor) || !Number.isSafeInteger(window.expiresAt) ||
          windows.has(window.id) || window.id === closedWindowId ||
          (old ? old.actor !== window.actor || old.expiresAt !== window.expiresAt
               : this.#usedWindows.has(window.id) || window.expiresAt <= now)) {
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
            (!Array.isArray(window.adjudication.sources) || !window.adjudication.sources.every(isRuleId))))) {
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
    if (resolution) {
      this.#events.push({
        audience: [resolution.window.actor],
        data: {
          type: 'rule.choice',
          window: resolution.window,
          candidateId: resolution.type === 'choice' ? resolution.candidateId : null,
          at: now,
        },
      })
    }
    for (const event of transition.events) this.#events.push(event)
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
    } else if (command.action.type === 'rule.choose') {
      const { windowId, candidateId } = command.action
      const window = this.#windows.get(windowId)
      if (!window || window.actor !== actor || window.adjudication) return reject('NOT_ALLOWED')
      if (now >= window.expiresAt) return reject('EXPIRED')
      this.#advanceExpired(now)
      const activeWindow = this.#windows.get(windowId)
      if (!activeWindow || activeWindow.actor !== actor || activeWindow.adjudication ||
          !activeWindow.candidates.some(candidate => candidate.id === candidateId)) return reject('NOT_ALLOWED')
      this.#resolveWindow({ type: 'choice', window: activeWindow, candidateId }, now)
    } else {
      if (actor !== 'moderator') return reject('NOT_ALLOWED')
      const action = command.action
      const window = this.#windows.get(action.windowId)
      if (!window) return reject('NOT_ALLOWED')
      if (now >= window.expiresAt) return reject('EXPIRED')
      this.#advanceExpired(now)
      const activeWindow = this.#windows.get(action.windowId)
      if (!activeWindow) return reject('NOT_ALLOWED')
      let transition: RuleTransition<State> | null | undefined
      if (action.type === 'rule.adjudicate') {
        if (activeWindow.actor !== 'moderator' || !activeWindow.adjudication) return reject('NOT_ALLOWED')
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

  /** 只从规则日志中读取向全桌公开的事件。 */
  publicView(now: number): Pick<RuleView, 'cursor' | 'events'> {
    if (!Number.isSafeInteger(now) || now < this.#lastTime) throw new Error('规则视图的查询时间无效')
    this.#advanceExpired(now)
    return projectEvents<RuleViewer | null, RuleEvent>(this.#events, null)
  }

  grimoireSnapshot() {
    return this.#grimoire ? structuredClone(this.#grimoire(structuredClone(this.#state))) : undefined
  }

  view(viewer: RuleViewer, now: number, after = 0): RuleView {
    if (!this.#isViewer(viewer)) throw new Error('规则视角无效')
    if (!Number.isSafeInteger(now) || now < this.#lastTime) throw new Error('规则视图的查询时间无效')
    this.#advanceExpired(now)
    const projection = projectEvents(this.#events, viewer)
    const validAfter = Number.isSafeInteger(after) && after >= 0 && after <= projection.cursor ? after : 0
    const windows = [...this.#windows.values()].filter(window => window.actor === viewer && now < window.expiresAt)
    const grimoire = viewer === 'moderator' ? this.grimoireSnapshot() : undefined
    return {
      viewer, epoch: this.#epoch(viewer), windows: structuredClone(windows), cursor: projection.cursor,
      events: projection.events.slice(validAfter),
      ...(grimoire === undefined ? {} : { grimoire }),
    }
  }
}
