import { expect, it } from 'vitest'

import { networkStatus, recentObservation, tunStatus } from './network-status'

it('distinguishes a configured TUN from an available running core', () => {
  const runtime = {
    mode: 'Service',
    tunCapable: true,
    service: 'ready',
    opInFlight: false,
  } as const
  expect(tunStatus(true, runtime)).toBe('enabled')
  expect(tunStatus(false, runtime)).toBe('disabled')
  expect(tunStatus(true, { ...runtime, mode: 'NotRunning' })).toBe('offline')
  expect(
    tunStatus(true, { ...runtime, tunCapable: false, service: 'unavailable' }),
  ).toBe('unavailable')
  expect(tunStatus(true, null)).toBe('unknown')
  expect(tunStatus(true, { ...runtime, opInFlight: true })).toBe('unknown')
})

it('shows recent activity over disabled automation and drops expired status', () => {
  const overview = {
    campusEnabled: false,
    campus: 'connected',
    meshEnabled: false,
    meshState: 'running',
    meshRoute: 'conflict',
    observedAt: 1000,
    meshObservedAt: 1000,
    campusObservedAt: 960,
    meshOnline: 2,
  } as const
  expect(networkStatus(overview, false, true)).toMatchObject({
    campus: 'unknown',
    mesh: 'conflict',
  })
  expect(networkStatus(overview, true, false)).toMatchObject({
    campus: 'connected',
    mesh: 'unknown',
  })
  const fresh = recentObservation(overview.observedAt, 1059)
  const stale = recentObservation(overview.observedAt, 1060)
  expect(recentObservation(null, 1000)).toBe(false)
  expect(networkStatus(overview, fresh)).toMatchObject({
    campus: 'connected',
    mesh: 'conflict',
    showCampus: true,
    showMesh: true,
  })
  expect(networkStatus(overview, stale)).toMatchObject({
    campus: 'unknown',
    mesh: 'unknown',
    showCampus: false,
    showMesh: false,
  })
  expect(
    networkStatus({ ...overview, meshEnabled: true }, stale),
  ).toMatchObject({
    mesh: 'unknown',
    showMesh: true,
  })
})
