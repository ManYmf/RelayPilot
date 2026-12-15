import {
  getSceneSession,
  sceneById,
  sceneStore,
  setSceneSession,
  type Trigger,
} from '@/store/scenes'
import { canApplySilently, matchesTrigger } from '@/utils/scene-plan'

import type { CampusStatus } from './bindings'
import { getCampusStatus, networkContext } from './cmds'
import { showNotice } from './notice-service'
import { applyScene, previewScene } from './scenes'

type WakeEvent = 'online' | 'resume'
const period = 45000

// A paused monitor, transition or route conflict cannot exclude a second
// matching rule. Keep other triggers in suggestion mode until it settles.
function onCampus(status: CampusStatus | null) {
  if (!status?.enabled) return undefined
  switch (status.stage) {
    case 'campus':
      return true
    case 'connected':
    case 'launched':
    case 'missingClient':
      return false
    default:
      return undefined
  }
}

// Only installed while a user has enabled a trigger. A suspended WebView
// rechecks on returning to the foreground; there is no background service.
export function monitorSceneTriggers(triggers: Trigger[]) {
  const active = triggers.filter((item) => item.enabled)
  if (!active.length) return
  const has = (kind: Trigger['kind']) =>
    active.some((item) => item.kind === kind)
  const networks = has('network')
  const editor = has('editor')
  const campus = has('campus')
  const observed = new Set<Trigger>()
  let disposed = false
  let running = false
  let queued: WakeEvent | undefined
  let previous = Date.now()
  let lastEvent = 0

  async function check(event?: WakeEvent) {
    if (disposed) return
    if (running) {
      if (event) queued = event
      return
    }
    running = true
    try {
      const [context, status] = await Promise.all([
        networks || editor
          ? networkContext(networks, editor).catch(() => null)
          : null,
        campus ? getCampusStatus().catch(() => null) : null,
      ])
      if (disposed) return
      const session = getSceneSession()
      const state = {
        names: context?.names,
        editor: context?.codeOpen,
        campus: onCampus(status),
        event,
      }
      const candidates: Trigger[] = []
      const matches: Trigger[] = []
      let missingObservation = false
      for (const trigger of active) {
        const matched = matchesTrigger(trigger, state)
        const wake = trigger.kind === 'online' || trigger.kind === 'resume'
        if (matched === false && !wake) {
          observed.delete(trigger)
          if (session.suggestion === trigger)
            setSceneSession({ suggestion: null })
        }
        if (matched === undefined) missingObservation = true
        if (matched) {
          matches.push(trigger)
          if (!observed.has(trigger)) candidates.push(trigger)
        }
      }
      if (session.applying || session.request || !candidates.length) return
      const first = candidates[0]
      const scene = sceneById(first.scene)
      if (!scene) return
      const request = { type: 'scene', scene } as const
      const plan = await previewScene(request).catch(() => null)
      if (
        disposed ||
        getSceneSession().applying ||
        getSceneSession().request ||
        !plan ||
        scene !== sceneById(first.scene)
      )
        return
      for (const item of candidates) {
        if (item.kind !== 'online' && item.kind !== 'resume') observed.add(item)
      }
      if (!plan.changes.length && !plan.blocked.length) return
      // A condition observed on a previous tick can still be active. Do not
      // let a later match silently override it or a suggestion-only rule.
      const conflicted = matches.some(
        (item) => item.scene !== first.scene || !item.automatic,
      )
      const unresolved = sceneStore
        .get()
        .history.some((entry) => entry.status !== 'applied')
      if (
        !unresolved &&
        !conflicted &&
        !missingObservation &&
        first.automatic &&
        canApplySilently(plan)
      ) {
        const result = await applyScene(request, plan)
        if (result === 'applied') {
          showNotice.success('center.trigger.applied')
          return
        }
      }
      if (!disposed) setSceneSession({ suggestion: first })
    } finally {
      running = false
      const next = queued
      queued = undefined
      if (next) void check(next)
    }
  }

  const onTick = () => {
    const now = Date.now()
    const resumed = now - previous > 2 * period
    previous = now
    if (resumed && has('resume')) void check('resume')
    else if (networks || editor || campus) void check()
  }
  const online = () => {
    if (Date.now() - lastEvent < 10000) return
    lastEvent = Date.now()
    void check('online')
  }
  const focus = () => {
    if (Date.now() - previous >= period) onTick()
  }
  if (networks || editor || campus) void check()
  const timer =
    networks || editor || campus || has('resume')
      ? window.setInterval(onTick, period)
      : undefined
  if (has('online') || networks || editor || campus)
    window.addEventListener('online', online)
  if (timer !== undefined) window.addEventListener('focus', focus)
  return () => {
    disposed = true
    window.clearInterval(timer)
    window.removeEventListener('online', online)
    window.removeEventListener('focus', focus)
    if (getSceneSession().suggestion) setSceneSession({ suggestion: null })
  }
}
