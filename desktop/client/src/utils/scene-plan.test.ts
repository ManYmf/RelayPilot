import { describe, expect, it } from 'vitest'

import {
  canApplySilently,
  matchesTrigger,
  planScene,
  unchanged,
} from './scene-plan'

type Controls = Parameters<typeof planScene>[0]
type Change = Parameters<typeof planScene>[1]

const base: Controls = {
  profile: 'profile-1',
  smartGroup: false,
  proxy: true,
  owner: 'merged',
  tun: true,
  coreReady: true,
  tunReady: true,
  mode: 'rule',
  strategy: 'balanced',
  campusAuto: false,
  campusInstalled: true,
  meshScope: 'a'.repeat(64),
  mesh: 'connected',
}

const controls = (overrides: Partial<Controls> = {}): Controls => ({
  ...base,
  ...overrides,
})

const change = (overrides: Partial<Change> = {}): Change => ({
  ...unchanged,
  ...overrides,
})

describe('planScene', () => {
  it('returns the before state and no work for null change fields', () => {
    const before = controls()
    const requested = change()
    const plan = planScene(before, requested)

    expect(plan.before).toBe(before)
    expect(plan.change).toBe(requested)
    expect(plan.changes).toEqual([])
    expect(plan.inverse).toEqual(unchanged)
    expect(plan.blocked).toEqual([])
    expect(plan.mismatch).toBe(false)
  })

  it('treats every matching non-null field as unchanged', () => {
    const before = controls({ campusAuto: true })
    const plan = planScene(
      before,
      change({
        proxy: true,
        tun: true,
        mode: 'rule',
        strategy: 'balanced',
        campusAuto: true,
        mesh: true,
      }),
    )

    expect(plan.changes).toEqual([])
    expect(plan.inverse).toEqual(unchanged)
    expect(plan.blocked).toEqual([])
    expect(plan.mismatch).toBe(false)
  })

  it('reports only changed fields and records their current values in the inverse', () => {
    const before = controls()
    const plan = planScene(
      before,
      change({
        proxy: false,
        tun: false,
        mode: 'global',
        strategy: 'stable',
        campusAuto: true,
        mesh: false,
      }),
    )

    expect(plan.changes).toEqual([
      'mode',
      'tun',
      'strategy',
      'proxy',
      'mesh',
      'campusAuto',
    ])
    expect(plan.inverse).toEqual({
      proxy: true,
      tun: true,
      mode: 'rule',
      strategy: 'balanced',
      mesh: true,
      campusAuto: false,
    })
    expect(plan.blocked).toEqual([])
    expect(plan.mismatch).toBe(false)
  })

  it('keeps untouched inverse fields null', () => {
    const plan = planScene(
      controls({ strategy: 'economy', tun: true }),
      change({ strategy: 'latency', tun: true, mode: 'rule', mesh: true }),
    )

    expect(plan.changes).toEqual(['strategy'])
    expect(plan.inverse).toEqual({ ...unchanged, strategy: 'economy' })
  })
})

describe('proxy ownership mismatch', () => {
  it('flags a requested proxy state that disagrees with the observed owner', () => {
    const before = controls({ owner: 'merged', proxy: false })
    const plan = planScene(before, change({ proxy: true }))

    expect(plan.mismatch).toBe(true)
    expect(plan.changes).toEqual(['proxy'])
    expect(plan.blocked).toEqual([])
    expect(plan.inverse).toEqual({ ...unchanged, proxy: true })
  })

  it('flags a stale disabled preference against the observed disabled owner', () => {
    const before = controls({ owner: 'disabled', proxy: true })
    const plan = planScene(before, change({ proxy: false }))

    expect(plan.mismatch).toBe(true)
    expect(plan.changes).toEqual(['proxy'])
    expect(plan.blocked).toEqual([])
    expect(plan.inverse).toEqual({ ...unchanged, proxy: false })
  })

  it('does not guess when ownership is unknown', () => {
    const before = controls({ owner: 'other', proxy: true })
    const plan = planScene(before, change({ proxy: false }))

    expect(plan.mismatch).toBe(false)
    expect(plan.changes).toEqual(['proxy'])
    expect(plan.blocked).toEqual(['owner'])
    expect(plan.inverse).toEqual(unchanged)
  })

  it('does not flag a mismatch when the plan does not touch the proxy', () => {
    const plan = planScene(
      controls({ owner: 'merged', proxy: false }),
      change({ strategy: 'stable' }),
    )

    expect(plan.mismatch).toBe(false)
    expect(plan.changes).toEqual(['strategy'])
    expect(plan.inverse).toEqual({ ...unchanged, strategy: 'balanced' })
  })
})

describe('blockers', () => {
  it('blocks proxy changes without a known owner', () => {
    const plan = planScene(
      controls({ owner: 'other' }),
      change({ proxy: true }),
    )

    expect(plan.changes).toEqual(['proxy'])
    expect(plan.blocked).toEqual(['owner'])
  })

  it('blocks mode changes without a profile', () => {
    const plan = planScene(
      controls({ profile: null }),
      change({ mode: 'global' }),
    )

    expect(plan.changes).toEqual(['mode'])
    expect(plan.blocked).toEqual(['profile'])
  })

  it('blocks mode changes when the core is not ready', () => {
    const plan = planScene(
      controls({ coreReady: false }),
      change({ mode: 'global' }),
    )

    expect(plan.changes).toEqual(['mode'])
    expect(plan.blocked).toEqual(['core'])
  })

  it('blocks mode changes when there is no current mode to restore', () => {
    const plan = planScene(controls({ mode: null }), change({ mode: 'global' }))

    expect(plan.changes).toEqual(['mode'])
    expect(plan.blocked).toEqual(['core'])
    expect(plan.inverse).toEqual({ ...unchanged, mode: null })
  })

  it('blocks enabling TUN when TUN capability is unavailable', () => {
    const plan = planScene(
      controls({ tun: false, tunReady: false }),
      change({ tun: true }),
    )

    expect(plan.changes).toEqual(['tun'])
    expect(plan.blocked).toEqual(['tun'])
  })

  it('combines core and TUN blockers without duplicating core', () => {
    const plan = planScene(
      controls({ tun: false, tunReady: false, coreReady: false }),
      change({ tun: true }),
    )

    expect(plan.changes).toEqual(['tun'])
    expect(plan.blocked).toEqual(['core', 'tun'])
  })

  it('allows disabling TUN without a running core or profile', () => {
    const plan = planScene(
      controls({ tun: true, tunReady: false, coreReady: false, profile: null }),
      change({ tun: false }),
    )

    expect(plan.changes).toEqual(['tun'])
    expect(plan.blocked).toEqual([])
  })

  it('blocks enabling campus automation when the client is missing', () => {
    const plan = planScene(
      controls({ campusAuto: false, campusInstalled: false }),
      change({ campusAuto: true }),
    )

    expect(plan.changes).toEqual(['campusAuto'])
    expect(plan.blocked).toEqual(['campus'])
  })

  it('allows disabling campus automation without the client', () => {
    const plan = planScene(
      controls({ campusAuto: true, campusInstalled: false }),
      change({ campusAuto: false }),
    )

    expect(plan.changes).toEqual(['campusAuto'])
    expect(plan.blocked).toEqual([])
    expect(plan.inverse).toEqual({ ...unchanged, campusAuto: true })
  })

  it.each([
    ['login', 'login'],
    ['conflict', 'conflict'],
    ['missing', 'mesh'],
    ['busy', 'mesh'],
    ['unavailable', 'mesh'],
  ] as const)('blocks a mesh change when the link is %s', (mesh, blocker) => {
    const plan = planScene(controls({ mesh }), change({ mesh: true }))

    expect(plan.changes).toEqual(['mesh'])
    expect(plan.blocked).toEqual([blocker])
  })

  it('blocks a mesh change when the link state is absent', () => {
    const plan = planScene(controls({ mesh: null }), change({ mesh: true }))

    expect(plan.changes).toEqual(['mesh'])
    expect(plan.blocked).toEqual(['mesh'])
  })

  it('does not block mesh changes that match the current link', () => {
    expect(
      planScene(controls({ mesh: 'connected' }), change({ mesh: true }))
        .blocked,
    ).toEqual([])
    expect(
      planScene(controls({ mesh: 'stopped' }), change({ mesh: false })).changes,
    ).toEqual([])
  })
})

describe('canApplySilently', () => {
  it('allows strategy-only plans', () => {
    const plan = planScene(controls(), change({ strategy: 'stable' }))

    expect(plan.changes).toEqual(['strategy'])
    expect(plan.blocked).toEqual([])
    expect(canApplySilently(plan)).toBe(true)
  })

  it('allows disabling campus automation', () => {
    const plan = planScene(
      controls({ campusAuto: true }),
      change({ campusAuto: false }),
    )

    expect(plan.changes).toEqual(['campusAuto'])
    expect(plan.blocked).toEqual([])
    expect(canApplySilently(plan)).toBe(true)
  })

  it('allows strategy combined with disabling campus automation', () => {
    const plan = planScene(
      controls({ campusAuto: true }),
      change({ strategy: 'stable', campusAuto: false }),
    )

    expect(plan.changes).toEqual(['strategy', 'campusAuto'])
    expect(plan.blocked).toEqual([])
    expect(canApplySilently(plan)).toBe(true)
  })

  it('rejects plans with no changes', () => {
    expect(canApplySilently(planScene(controls(), change()))).toBe(false)
  })

  it('rejects enabling campus automation', () => {
    const plan = planScene(controls(), change({ campusAuto: true }))

    expect(plan.blocked).toEqual([])
    expect(canApplySilently(plan)).toBe(false)
  })

  it('rejects proxy changes', () => {
    const plan = planScene(controls(), change({ proxy: false }))

    expect(plan.changes).toEqual(['proxy'])
    expect(plan.blocked).toEqual([])
    expect(canApplySilently(plan)).toBe(false)
  })

  it('rejects any blocked plan', () => {
    const plan = planScene(controls(), change({ strategy: 'stable' }))

    expect(canApplySilently({ ...plan, blocked: ['core'] })).toBe(false)
  })
})

describe('matchesTrigger', () => {
  it('matches a network name', () => {
    expect(
      matchesTrigger(
        { kind: 'network', name: 'home' },
        { names: ['home', 'work'] },
      ),
    ).toBe(true)
    expect(
      matchesTrigger({ kind: 'network', name: 'hotel' }, { names: ['home'] }),
    ).toBe(false)
    expect(
      matchesTrigger({ kind: 'network', name: 'home' }, {}),
    ).toBeUndefined()
    expect(
      matchesTrigger({ kind: 'network', name: 'home' }, { names: [] }),
    ).toBe(false)
  })

  it('matches campus and editor flags exactly', () => {
    expect(
      matchesTrigger({ kind: 'campus', name: 'campus' }, { campus: true }),
    ).toBe(true)
    expect(
      matchesTrigger({ kind: 'campus', name: 'campus' }, { campus: false }),
    ).toBe(false)
    expect(
      matchesTrigger({ kind: 'campus', name: 'campus' }, {}),
    ).toBeUndefined()
    expect(
      matchesTrigger({ kind: 'editor', name: 'editor' }, { editor: true }),
    ).toBe(true)
    expect(
      matchesTrigger({ kind: 'editor', name: 'editor' }, { editor: false }),
    ).toBe(false)
    expect(
      matchesTrigger({ kind: 'editor', name: 'editor' }, {}),
    ).toBeUndefined()
  })

  it('matches resume and online events', () => {
    expect(
      matchesTrigger({ kind: 'resume', name: '' }, { event: 'resume' }),
    ).toBe(true)
    expect(
      matchesTrigger({ kind: 'resume', name: '' }, { event: 'online' }),
    ).toBe(false)
    expect(matchesTrigger({ kind: 'resume', name: '' }, {})).toBe(false)
    expect(
      matchesTrigger({ kind: 'online', name: '' }, { event: 'online' }),
    ).toBe(true)
    expect(
      matchesTrigger({ kind: 'online', name: '' }, { event: 'resume' }),
    ).toBe(false)
  })
})
