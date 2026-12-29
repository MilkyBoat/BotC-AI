import { randomUUID } from 'node:crypto'

import type { Receipt } from '../../contracts/src/index.ts'
import type { RuleCommand, RuleView, RuleViewer, RuleWindow } from '../../contracts/src/rules.ts'
import { SeatMemory } from '../../agent-memory/src/seat-memory.ts'
import type { MemoryContext, VisibleMessage } from '../../agent-memory/src/seat-memory.ts'

export interface RuleDecision {
  viewer: RuleViewer
  epoch: number
  window: Pick<RuleWindow, 'id' | 'expiresAt' | 'candidates'>
  memory: MemoryContext
}

export type RuleAdapter = (decision: RuleDecision, signal: AbortSignal) =>
  string | null | Promise<string | null>

/** 所有读取和提交由服务端绑定到构造时指定的身份。 */
export interface RuleAgentOptions {
  viewer: RuleViewer
  view: () => RuleView | null
  messages?: () => readonly VisibleMessage[]
  submit: (command: RuleCommand) => Receipt
  decide: RuleAdapter
  now?: () => number
}

interface PendingDecision {
  epoch: number
  windowId: string
  expiresAt: number
  requestId: string
  controller: AbortController
  timer?: ReturnType<typeof setTimeout>
}

function isChoiceWindow(window: RuleWindow, viewer: RuleViewer, now: number): boolean {
  return window.actor === viewer && window.expiresAt > now &&
    window.candidates.length > 0 && !('adjudication' in window && window.adjudication)
}

/** 同一控权代次内，每个选择窗口最多请求一次。 */
export class RuleAgent {
  #options: RuleAgentOptions
  #memory: SeatMemory
  #attempts = new Set<string>()
  #epoch: number | undefined
  #pending: PendingDecision | undefined
  #stopped = false
  #now: () => number

  constructor(options: RuleAgentOptions) {
    this.#options = options
    this.#memory = new SeatMemory(options.viewer)
    this.#now = options.now ?? Date.now
  }

  #readView(): RuleView | null {
    const view = this.#options.view()
    if (!view || view.viewer !== this.#options.viewer) return null
    if (view.epoch !== this.#epoch) {
      this.#epoch = view.epoch
      this.#attempts.clear()
      this.#memory = new SeatMemory(view.viewer)
    }
    if (!this.#memory.observeRules(view)) return null
    if (this.#options.messages) this.#memory.observeMessages(this.#options.messages())
    return view
  }

  #activeWindow(view: RuleView | null, decision: PendingDecision): RuleWindow | undefined {
    if (view?.epoch !== decision.epoch) return undefined
    const now = this.#now()
    return view.windows.find(window =>
      window.id === decision.windowId && isChoiceWindow(window, view.viewer, now))
  }

  #cancel(): void {
    const pending = this.#pending
    this.#pending = undefined
    if (pending) {
      clearTimeout(pending.timer)
      pending.controller.abort()
    }
  }

  stop(): void {
    this.#stopped = true
    this.#cancel()
  }

  #scheduleExpiry(pending: PendingDecision): ReturnType<typeof setTimeout> {
    const delay = Math.min(2_147_483_647, Math.max(0, pending.expiresAt - this.#now()))
    const timer = setTimeout(() => {
      if (this.#pending !== pending) return
      if (this.#now() < pending.expiresAt) {
        pending.timer = this.#scheduleExpiry(pending)
        return
      }
      this.#cancel()
      this.wake()
    }, delay)
    return timer.unref()
  }

  wake(): void {
    if (this.#stopped) return
    const view = this.#readView()
    if (this.#pending) {
      if (this.#activeWindow(view, this.#pending)) return
      this.#cancel()
    }
    if (!view) return

    const now = this.#now()
    const window = view.windows.find(item =>
      !this.#attempts.has(item.id) && isChoiceWindow(item, view.viewer, now))
    if (!window) return

    this.#attempts.add(window.id)
    const pending: PendingDecision = {
      epoch: view.epoch,
      windowId: window.id,
      expiresAt: window.expiresAt,
      requestId: randomUUID(),
      controller: new AbortController(),
    }
    this.#pending = pending
    pending.timer = this.#scheduleExpiry(pending)
    const { id, expiresAt, candidates } = window
    const context: RuleDecision = {
      viewer: view.viewer,
      epoch: view.epoch,
      window: { id, expiresAt, candidates: structuredClone(candidates) },
      memory: this.#memory.context(),
    }
    void this.#runDecision(pending, context)
  }

  async #runDecision(pending: PendingDecision, context: RuleDecision): Promise<void> {
    try {
      const candidateId = await this.#options.decide(context, pending.controller.signal)
      if (this.#pending !== pending) return
      const active = this.#activeWindow(this.#readView(), pending)
      if (candidateId !== null && active?.candidates.some(candidate => candidate.id === candidateId)) {
        this.#options.submit({
          requestId: pending.requestId,
          epoch: pending.epoch,
          action: { type: 'rule.choose', windowId: pending.windowId, candidateId },
        })
      }
    } catch {
      // 生成或提交失败后，仍由服务端决定该窗口何时关闭。
    } finally {
      if (this.#pending === pending) {
        clearTimeout(pending.timer)
        this.#pending = undefined
        this.wake()
      }
    }
  }
}
