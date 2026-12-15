import { useCallback, useSyncExternalStore } from 'react'

import { observationLifetime, recentObservation } from '@/utils/network-status'

export function useRecentObservation(at: number | null | undefined) {
  const subscribe = useCallback(
    (expire: () => void) => {
      if (at == null) return () => {}
      const remaining = (at + observationLifetime) * 1000 - Date.now()
      if (remaining <= 0) return () => {}
      const timer = window.setTimeout(expire, Math.ceil(remaining))
      return () => window.clearTimeout(timer)
    },
    [at],
  )
  return useSyncExternalStore(subscribe, () =>
    recentObservation(at, Date.now() / 1000),
  )
}
