import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SceneRequest, Snapshot } from '@/store/scenes'
import {
  builtins,
  defaultWeights,
  planScene,
  unchanged,
} from '@/utils/scene-plan'

import type { ChangeStatus, NetworkControls } from './bindings'

const api = vi.hoisted(() => ({
  getNetworkControls: vi.fn<() => Promise<NetworkControls>>(),
  applyNetworkChange: vi.fn<() => Promise<ChangeStatus>>(),
  finish: vi.fn(),
}))
vi.mock('./cmds', () => api)
vi.mock('./query-client', () => ({ revalidateQueries: vi.fn(async () => {}) }))
vi.mock('./notice-service', () => ({ showNotice: { error: vi.fn() } }))
vi.mock('@/store/tasks', () => ({ beginTask: () => ({ finish: api.finish }) }))

const state: NetworkControls = {
  profile: 'lab',
  smartGroup: true,
  proxy: true,
  owner: 'merged',
  tun: false,
  coreReady: true,
  tunReady: true,
  mode: 'rule',
  strategy: 'balanced',
  campusAuto: true,
  campusInstalled: true,
  mesh: 'connected',
  meshScope: 'a'.repeat(64),
}
const scene = builtins.find((item) => item.id === 'economy')!
let request: Extract<SceneRequest, { type: 'scene' }>
const journal = (): Snapshot => ({
  time: 1,
  profile: state.profile,
  scene: scene.id,
  status: 'applied',
  inverse: { ...unchanged, strategy: 'stable' },
})
let storage: string | null
const write = vi.fn((_key: string, value: string) => {
  storage = value
})
async function boot() {
  vi.resetModules()
  const store = await import('@/store/scenes')
  request = { type: 'scene', scene: store.sceneById(scene.id)! }
  return { ...store, ...(await import('./scenes')) }
}

beforeEach(() => {
  // A leftover one-shot command result must not be consumed by the next case.
  vi.resetAllMocks()
  storage = null
  vi.stubGlobal('window', {
    localStorage: { getItem: () => storage, setItem: write },
  })
  api.getNetworkControls.mockResolvedValue(state)
  api.applyNetworkChange.mockResolvedValue('applied')
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('network scene recovery', () => {
  it('saves the inverse before IPC and refuses a concurrent command', async () => {
    const { applyScene, previewScene, sceneStore, getSceneSession } =
      await boot()
    const plan = await previewScene(request)
    let complete!: (result: ChangeStatus) => void
    api.applyNetworkChange.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = resolve
        }),
    )
    const pending = applyScene(request, plan)
    expect(JSON.parse(storage!).data.history[0]).toMatchObject({
      status: 'pending',
      inverse: { strategy: 'balanced', proxy: null, mesh: null },
    })
    expect(getSceneSession().applying).toBe(true)
    expect(await applyScene(request, plan)).toBe('busy')
    expect(api.applyNetworkChange).toHaveBeenCalledTimes(1)
    complete('applied')
    expect(await pending).toBe('applied')
    expect(sceneStore.get().last).toBe(scene.id)
    expect(sceneStore.get().history[0].status).toBe('applied')
    expect(api.finish).toHaveBeenCalledWith('completed')
    expect(getSceneSession().applying).toBe(false)
  })

  it.each(['busy', 'outdated', 'blocked', 'restored'] as const)(
    'keeps all 12 existing records on %s',
    async (status) => {
      const { applyScene, previewScene, sceneStore } = await boot()
      const history = Array.from({ length: 12 }, (_, i) => ({
        ...journal(),
        time: 100 - i,
      }))
      sceneStore.update((data) => ({ ...data, history }))
      api.applyNetworkChange.mockResolvedValueOnce(status)
      expect(await applyScene(request, await previewScene(request))).toBe(
        status,
      )
      expect(sceneStore.get().history).toEqual(history)
      expect(sceneStore.get().last).toBeNull()
      expect(api.finish).toHaveBeenCalledWith(
        status === 'busy' ? 'busy' : 'failed',
      )
    },
  )

  it('survives a lost reply and a failed completion write without claiming success', async () => {
    const { applyScene, previewScene, sceneStore } = await boot()
    api.applyNetworkChange.mockRejectedValueOnce(new Error('transport'))
    expect(await applyScene(request, await previewScene(request))).toBe(
      'review',
    )
    expect(sceneStore.get().history[0].status).toBe('review')
    api.applyNetworkChange.mockImplementationOnce(async () => {
      write.mockImplementationOnce(() => {
        throw new Error('quota')
      })
      return 'applied'
    })
    expect(await applyScene(request, await previewScene(request))).toBe(
      'review',
    )
    const fresh = await boot()
    expect(fresh.sceneStore.get().history.map((r) => r.status)).toEqual([
      'pending',
      'review',
    ])
    expect(api.finish).toHaveBeenLastCalledWith('unverified')
  })

  it.each([
    '{',
    '{"version":2,"data":{}}',
    '{"version":1,"data":{"history":"corrupt"}}',
  ])('leaves unsupported data intact (%s)', async (raw) => {
    storage = raw
    const { applyScene, previewScene, sceneStore } = await boot()
    expect(sceneStore.readable).toBe(false)
    expect(await applyScene(request, await previewScene(request))).toBe(
      'noStorage',
    )
    expect(api.applyNetworkChange).not.toHaveBeenCalled()
    expect(storage).toBe(raw)
  })

  it('cancels before dispatch on quota or a newer storage revision', async () => {
    const { applyScene, previewScene } = await boot()
    write.mockImplementationOnce(() => {
      throw new Error('quota')
    })
    expect(await applyScene(request, await previewScene(request))).toBe(
      'noStorage',
    )
    storage = 'newer revision'
    expect(await applyScene(request, await previewScene(request))).toBe(
      'noStorage',
    )
    expect(storage).toBe('newer revision')
    expect(api.applyNetworkChange).not.toHaveBeenCalled()
  })

  it('blocks restoration across profiles and controller/account changes', async () => {
    const { applyScene, previewScene, sceneStore } = await boot()
    const snapshot: Snapshot = {
      ...journal(),
      profile: 'old',
      inverse: { ...unchanged, mesh: false },
      meshScope: 'b'.repeat(64),
    }
    sceneStore.update((data) => ({ ...data, history: [snapshot] }))
    const restore: SceneRequest = { type: 'restore', snapshot }
    expect((await previewScene(restore)).blocked).toEqual([
      'changed',
      'account',
    ])
    expect(await applyScene(restore, planScene(state, snapshot.inverse))).toBe(
      'outdated',
    )
    expect(api.applyNetworkChange).not.toHaveBeenCalled()
  })

  it('rejects stale scene edits, detached recovery entries, and changed targets', async () => {
    const { applyScene, previewScene } = await boot()
    const preview = await previewScene(request)
    expect(
      await applyScene({ type: 'scene', scene: { ...scene } }, preview),
    ).toBe('outdated')
    expect(
      await applyScene(
        { type: 'strategy', change: { ...unchanged, strategy: 'stable' } },
        preview,
      ),
    ).toBe('outdated')
    const snapshot = journal()
    expect(
      await applyScene(
        { type: 'restore', snapshot },
        planScene(state, snapshot.inverse),
      ),
    ).toBe('outdated')
    expect(api.applyNetworkChange).not.toHaveBeenCalled()
  })

  it('compares custom scores by value and keeps their exact inverse after reload', async () => {
    const { applyScene, previewScene, validChange } = await boot()
    const change = { ...unchanged, strategy: defaultWeights }
    expect(validChange(change)).toBe(true)
    for (const latency of [0, 11, 2.5, '5', null])
      expect(
        validChange({
          ...change,
          strategy: { custom: { ...defaultWeights.custom, latency } },
        }),
      ).toBe(false)
    expect(
      planScene({ ...state, strategy: structuredClone(defaultWeights) }, change)
        .changes,
    ).toEqual([])
    api.getNetworkControls.mockResolvedValueOnce({
      ...state,
      strategy: defaultWeights,
    })
    expect(await applyScene(request, await previewScene(request))).toBe(
      'applied',
    )
    expect((await boot()).sceneStore.get().history[0].inverse.strategy).toEqual(
      defaultWeights,
    )
  })
})

describe('diagnostic repair validity', () => {
  it('keeps changes observed during a running check and blocks obsolete previews', async () => {
    const { previewScene, applyScene } = await boot()
    const { expireDiagnosis, getDiagnosis, updateDiagnosis } = await import(
      '@/store/diagnostics'
    )
    const report = { time: Date.now(), rows: [] }
    const repair = {
      type: 'repair',
      report,
      change: { ...unchanged, proxy: false },
    } as const
    updateDiagnosis({ running: true, report: null, failed: false })
    expireDiagnosis()
    expect(getDiagnosis().stale).toBe(true)
    updateDiagnosis({ ...getDiagnosis(), running: false, report, basis: state })
    expect((await previewScene(repair)).blocked).toContain('stale')
    updateDiagnosis({ running: false, report, basis: state, failed: false })
    const plan = await previewScene(repair)
    expect(plan.blocked).toEqual([])
    expireDiagnosis()
    expect(await applyScene(repair, plan)).toBe('outdated')
    expect(api.applyNetworkChange).not.toHaveBeenCalled()
    expect(storage).toBeNull()
  })
  it('requires the same report, a recent observation and unchanged proxy, TUN, core and profile', async () => {
    const { previewScene } = await boot()
    const { updateDiagnosis } = await import('@/store/diagnostics')
    const report = { time: Date.now(), rows: [] }
    const repair = {
      type: 'repair',
      report,
      change: { ...unchanged, proxy: false },
    } as const
    updateDiagnosis({ running: false, report, basis: state, failed: false })
    for (const difference of [
      { profile: 'other' },
      { owner: 'disabled' as const },
      { proxy: false },
      { tun: true },
      { coreReady: false },
      { tunReady: false },
    ]) {
      api.getNetworkControls.mockResolvedValueOnce({ ...state, ...difference })
      expect((await previewScene(repair)).blocked).toContain('stale')
    }
    expect(
      (await previewScene({ ...repair, report: { ...report } })).blocked,
    ).toContain('stale')
    report.time -= 61000
    expect((await previewScene(repair)).blocked).toContain('stale')
  })
})
