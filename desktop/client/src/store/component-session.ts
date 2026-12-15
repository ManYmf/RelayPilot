import { useSyncExternalStore } from 'react'

import type {
  ComponentAction,
  ComponentUpdates,
  ExternalComponentId,
  WindowsSshUpdates,
} from '@/services/bindings'
import type { verifiedOutcome } from '@/utils/component-actions'

import { expireDiagnosis } from './diagnostics'
import { beginTask, type TaskResult } from './tasks'

type Operation = 'check' | 'refresh' | ComponentAction
type Session = {
  pending: Operation | null
  updates?: ComponentUpdates
  sshUpdates?: WindowsSshUpdates
  report: {
    name: string
    result: ReturnType<typeof verifiedOutcome>
    stale: boolean
  } | null
  scanFailed: boolean
}

const listeners = new Set<() => void>()
let state: Session = { pending: null, report: null, scanFailed: false }

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const getComponentSession = () => state
export const useComponentSession = () =>
  useSyncExternalStore(subscribe, getComponentSession)

export function updateSession(patch: Partial<Session>) {
  state = { ...state, ...patch }
  for (const listener of listeners) listener()
}

// An installer may outlive its page. Reject overlaps instead of replaying an
// earlier confirmation against a different inventory when the installer exits.
export async function runComponentTask(
  kind: Operation,
  run: () => Promise<TaskResult>,
  component?: ExternalComponentId,
) {
  if (state.pending) return
  const changesComponents = kind !== 'check' && kind !== 'refresh'
  if (changesComponents) expireDiagnosis()
  updateSession({ pending: kind })
  const task = beginTask(kind, false, component)
  try {
    const outcome = await run()
    task.finish(outcome)
    return outcome
  } catch (error) {
    task.finish('failed')
    throw error
  } finally {
    if (changesComponents) expireDiagnosis()
    updateSession({ pending: null })
  }
}
