import { useSyncExternalStore } from 'react'

import type { NetworkControls } from '@/services/bindings'
import type { Report } from '@/utils/network-report'
import { recentObservation } from '@/utils/network-status'

type State = {
  basis?: NetworkControls | null
  stale?: boolean
  running: boolean
  report: Report | null
  failed: boolean
}
let state: State = { running: false, report: null, failed: false }
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export const getDiagnosis = () => state
export const useDiagnosis = () => useSyncExternalStore(subscribe, getDiagnosis)
export function updateDiagnosis(next: State) {
  state = next
  for (const notify of listeners) notify()
}

export function expireDiagnosis() {
  if ((state.running || state.report) && !state.stale)
    updateDiagnosis({ ...state, stale: true })
}

// Only the same in-memory report may authorize a repair. Neither the controls
// nor the subscription identifier belong in the exported summary.
export function canRepair(report: Report, current: NetworkControls) {
  const { basis } = state
  return !!(
    !state.running &&
    !state.stale &&
    state.report === report &&
    recentObservation(report.time / 1000, Date.now() / 1000) &&
    basis &&
    basis.profile === current.profile &&
    basis.owner === current.owner &&
    basis.proxy === current.proxy &&
    basis.tun === current.tun &&
    basis.tunReady === current.tunReady &&
    basis.coreReady === current.coreReady
  )
}
