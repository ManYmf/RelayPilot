import type { NetworkOverview, RunStateView } from '@/services/bindings'

export function tunStatus(
  configured: boolean | null | undefined,
  runtime: Pick<
    RunStateView,
    'mode' | 'tunCapable' | 'service' | 'opInFlight'
  > | null,
): 'unknown' | 'disabled' | 'offline' | 'enabled' | 'unavailable' {
  if (configured === undefined) return 'unknown'
  if (!configured) return 'disabled'
  if (!runtime || runtime.opInFlight) return 'unknown'
  if (runtime.mode === 'NotRunning') return 'offline'
  if (runtime.tunCapable) return 'enabled'
  return runtime.service === 'unknown' ? 'unknown' : 'unavailable'
}

export function meshState(state: string | null | undefined) {
  switch (state) {
    case 'running':
    case 'starting':
    case 'login':
    case 'offline':
    case 'missing':
    case 'stopped':
      return state
    default:
      return 'unknown'
  }
}

export const observationLifetime = 60

export function recentObservation(at: number | null | undefined, now: number) {
  return at != null && at <= now && now - at < observationLifetime
}

export function networkStatus(
  overview: NetworkOverview | undefined,
  campusFresh: boolean,
  meshFresh = campusFresh,
) {
  const sample = meshFresh ? overview : undefined
  const campus = (campusFresh ? overview?.campus : undefined) ?? 'unknown'
  const mesh =
    sample?.meshRoute === 'conflict' ? 'conflict' : meshState(sample?.meshState)
  return {
    campus,
    mesh,
    showCampus:
      overview?.campusEnabled ||
      campus === 'connected' ||
      campus === 'conflict',
    showMesh:
      overview?.meshEnabled ||
      mesh === 'running' ||
      mesh === 'starting' ||
      mesh === 'conflict',
  } as const
}
