import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Trigger } from '@/store/scenes'
import {
  planScene,
  unchanged,
  type Scene,
  type ScenePlan,
} from '@/utils/scene-plan'

import { getCampusStatus, networkContext } from './cmds'
import { showNotice } from './notice-service'
import { monitorSceneTriggers } from './scene-triggers'
import { applyScene, previewScene } from './scenes'

const store = vi.hoisted(() => {
  const state = {
    session: {
      request: null as unknown,
      applying: false,
      suggestion: null as unknown,
    },
    history: [] as Array<{ status: string }>,
    scenes: new Map<string, unknown>(),
  }
  return {
    state,
    getSceneSession: () => state.session,
    setSceneSession: (patch: Record<string, unknown>) => {
      Object.assign(state.session, patch)
    },
    sceneById: (id: string | null) => state.scenes.get(id ?? ''),
    sceneStore: { get: () => ({ history: state.history }) },
  }
})

vi.mock('@/store/scenes', () => ({
  getSceneSession: store.getSceneSession,
  sceneById: store.sceneById,
  sceneStore: store.sceneStore,
  setSceneSession: store.setSceneSession,
}))

vi.mock('./cmds', () => ({
  getCampusStatus: vi.fn(),
  networkContext: vi.fn(),
}))

vi.mock('./notice-service', () => ({
  showNotice: { success: vi.fn() },
}))

vi.mock('./scenes', () => ({
  applyScene: vi.fn(),
  previewScene: vi.fn(),
}))

const readContext = vi.mocked(networkContext)
const readCampus = vi.mocked(getCampusStatus)
const preview = vi.mocked(previewScene)
const apply = vi.mocked(applyScene)
const successNotice = vi.mocked(showNotice.success)

const context = (names: string[]) => ({ names, codeOpen: false })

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
  mesh: 'connected',
  meshScope: 'a'.repeat(64),
}

const controls = (overrides: Partial<Controls> = {}): Controls => ({
  ...base,
  ...overrides,
})

const plan = (
  change: Partial<Change> = {},
  overrides: Partial<Controls> = {},
) => planScene(controls(overrides), { ...unchanged, ...change })

const scene = (id: string, change: Partial<Change> = {}): Scene => ({
  id,
  name: id,
  change: { ...unchanged, ...change },
})

const trigger = (overrides: Partial<Trigger> = {}): Trigger => ({
  kind: 'network',
  name: 'home',
  scene: 'home',
  automatic: false,
  enabled: true,
  ...overrides,
})

const flush = () => vi.advanceTimersByTimeAsync(0)

let browser = new EventTarget()
let dispose: (() => void) | undefined

const installWindow = () => {
  browser = new EventTarget()
  Object.assign(browser, {
    setInterval: (callback: () => void, timeout?: number) =>
      globalThis.setInterval(callback, timeout),
    clearInterval: (timer?: number) => globalThis.clearInterval(timer),
  })
  vi.stubGlobal('window', browser)
}

const start = (triggers: Trigger[]) => {
  dispose = monitorSceneTriggers(triggers)
  return dispose
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1_000_000)
  vi.resetAllMocks()
  dispose = undefined
  store.state.session.request = null
  store.state.session.applying = false
  store.state.session.suggestion = null
  store.state.history = []
  store.state.scenes.clear()
  installWindow()
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('monitorSceneTriggers', () => {
  it('ignores disabled triggers without installing sensors', async () => {
    const disabled = [
      trigger({ enabled: false }),
      trigger({ kind: 'online', name: '', enabled: false }),
    ]

    expect(start(disabled)).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)

    browser.dispatchEvent(new Event('online'))
    await flush()

    expect(readContext).not.toHaveBeenCalled()
    expect(readCampus).not.toHaveBeenCalled()
    expect(preview).not.toHaveBeenCalled()
  })

  it('handles an event-only trigger without polling other sensors', async () => {
    const home = scene('home', { strategy: 'stable' })
    const online = trigger({ kind: 'online', name: '', scene: 'home' })
    store.state.scenes.set('home', home)
    preview.mockResolvedValue(plan({ strategy: 'stable' }))

    start([online])

    expect(vi.getTimerCount()).toBe(0)
    expect(readContext).not.toHaveBeenCalled()
    expect(readCampus).not.toHaveBeenCalled()

    browser.dispatchEvent(new Event('online'))
    await flush()

    expect(preview).toHaveBeenCalledTimes(1)
    expect(preview).toHaveBeenCalledWith({ type: 'scene', scene: home })
    expect(store.state.session.suggestion).toBe(online)
    expect(apply).not.toHaveBeenCalled()
    expect(successNotice).not.toHaveBeenCalled()
  })

  it('acts once per positive network transition and re-arms after a loss', async () => {
    const home = scene('home', { strategy: 'stable' })
    const homeTrigger = trigger()
    store.state.scenes.set('home', home)
    preview.mockResolvedValue(plan({ strategy: 'stable' }))
    readContext.mockResolvedValue(context(['home']))

    start([homeTrigger])
    await flush()

    expect(preview).toHaveBeenCalledTimes(1)
    expect(store.state.session.suggestion).toBe(homeTrigger)

    await vi.advanceTimersByTimeAsync(45_000)
    await flush()
    await vi.advanceTimersByTimeAsync(45_000)
    await flush()

    expect(preview).toHaveBeenCalledTimes(1)
    expect(store.state.session.suggestion).toBe(homeTrigger)

    readContext.mockResolvedValue(context(['other']))
    await vi.advanceTimersByTimeAsync(45_000)
    await flush()

    expect(store.state.session.suggestion).toBeNull()

    readContext.mockResolvedValue(context(['home']))
    await vi.advanceTimersByTimeAsync(45_000)
    await flush()

    expect(preview).toHaveBeenCalledTimes(2)
    expect(store.state.session.suggestion).toBe(homeTrigger)
  })

  it('debounces repeated online events for ten seconds', async () => {
    const home = scene('home', { strategy: 'stable' })
    const online = trigger({ kind: 'online', name: '', scene: 'home' })
    store.state.scenes.set('home', home)
    preview.mockResolvedValue(plan({ strategy: 'stable' }))

    start([online])

    browser.dispatchEvent(new Event('online'))
    browser.dispatchEvent(new Event('online'))
    await flush()

    expect(preview).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(10_000)
    browser.dispatchEvent(new Event('online'))
    await flush()

    expect(preview).toHaveBeenCalledTimes(2)
  })

  it('only suggests when matching triggers point at different scenes', async () => {
    const home = scene('home', { strategy: 'stable' })
    const work = scene('work', { strategy: 'stable' })
    const homeTrigger = trigger({
      name: 'home',
      scene: 'home',
      automatic: true,
    })
    const workTrigger = trigger({
      name: 'work',
      scene: 'work',
      automatic: true,
    })
    store.state.scenes.set('home', home)
    store.state.scenes.set('work', work)
    preview.mockResolvedValue(plan({ strategy: 'stable' }))
    readContext.mockResolvedValue(context(['home', 'work']))

    start([homeTrigger, workTrigger])
    await flush()

    expect(preview).toHaveBeenCalledTimes(1)
    expect(preview).toHaveBeenCalledWith({ type: 'scene', scene: home })
    expect(apply).not.toHaveBeenCalled()
    expect(successNotice).not.toHaveBeenCalled()
    expect(store.state.session.suggestion).toBe(homeTrigger)
  })

  it('keeps earlier matching conditions in conflict checks', async () => {
    const home = trigger({ automatic: true })
    const work = trigger({ name: 'work', scene: 'work', automatic: true })
    store.state.scenes.set('home', scene('home', { strategy: 'stable' }))
    store.state.scenes.set('work', scene('work', { strategy: 'latency' }))
    readContext
      .mockResolvedValueOnce(context(['home']))
      .mockResolvedValue(context(['home', 'work']))
    preview
      .mockResolvedValueOnce(plan({ strategy: 'balanced' }))
      .mockResolvedValue(plan({ strategy: 'latency' }))
    start([home, work])
    await flush()
    await vi.advanceTimersByTimeAsync(45_000)
    expect(apply).not.toHaveBeenCalled()
    expect(store.state.session.suggestion).toBe(work)
  })

  it('will not automatically change settings when another enabled sensor fails', async () => {
    const online = trigger({ kind: 'online', name: '', automatic: true })
    store.state.scenes.set('home', scene('home', { strategy: 'stable' }))
    readContext.mockRejectedValue(new Error('offline'))
    preview.mockResolvedValue(plan({ strategy: 'stable' }))
    start([online, trigger({ name: 'work', scene: 'work', automatic: true })])
    await flush()
    browser.dispatchEvent(new Event('online'))
    await flush()
    expect(apply).not.toHaveBeenCalled()
    expect(store.state.session.suggestion).toBe(online)
  })

  it.each(['disabled', 'checking', 'waiting', 'confirming'] as const)(
    'will not silently override an unresolved campus condition in state %s',
    async (stage) => {
      const online = trigger({ kind: 'online', name: '', automatic: true })
      store.state.scenes.set('home', scene('home', { strategy: 'stable' }))
      readCampus.mockResolvedValue({
        stage,
        enabled: stage !== 'disabled',
        installed: true,
      })
      preview.mockResolvedValue(plan({ strategy: 'stable' }))
      start([
        online,
        trigger({ kind: 'campus', name: '', scene: 'work', automatic: true }),
      ])
      await flush()
      browser.dispatchEvent(new Event('online'))
      await flush()
      expect(apply).not.toHaveBeenCalled()
      expect(store.state.session.suggestion).toBe(online)
    },
  )

  it('applies an explicitly enabled campus trigger only once after a positive observation', async () => {
    const campus = trigger({ kind: 'campus', name: '', automatic: true })
    store.state.scenes.set('home', scene('home', { strategy: 'stable' }))
    readCampus.mockResolvedValue({
      stage: 'campus',
      enabled: true,
      installed: true,
    })
    preview.mockResolvedValue(plan({ strategy: 'stable' }))
    apply.mockResolvedValue('applied')
    start([campus])
    await flush()
    await vi.advanceTimersByTimeAsync(45000)
    expect(apply).toHaveBeenCalledTimes(1)
    expect(readContext).not.toHaveBeenCalled()
  })

  it('drops a preview that resolves after cleanup', async () => {
    const home = scene('home', { strategy: 'stable' })
    const homeTrigger = trigger({ automatic: true })
    store.state.scenes.set('home', home)
    readContext.mockResolvedValue(context(['home']))

    let resolvePreview: (value: ScenePlan) => void = () => undefined
    preview.mockReturnValue(
      new Promise<ScenePlan>((resolve) => {
        resolvePreview = resolve
      }),
    )

    const stop = start([homeTrigger])
    await flush()

    expect(preview).toHaveBeenCalledTimes(1)

    stop?.()
    dispose = undefined

    resolvePreview(plan({ strategy: 'stable' }))
    await flush()

    expect(apply).not.toHaveBeenCalled()
    expect(successNotice).not.toHaveBeenCalled()
    expect(store.state.session.suggestion).toBeNull()
  })

  it.each(['pending', 'review'] as const)(
    'does not apply an automatic scene while the journal is %s',
    async (status) => {
      const home = scene('home', { strategy: 'stable' })
      const homeTrigger = trigger({ automatic: true })
      store.state.scenes.set('home', home)
      store.state.history = [{ status }]
      readContext.mockResolvedValue(context(['home']))
      preview.mockResolvedValue(plan({ strategy: 'stable' }))

      start([homeTrigger])
      await flush()

      expect(apply).not.toHaveBeenCalled()
      expect(successNotice).not.toHaveBeenCalled()
      expect(store.state.session.suggestion).toBe(homeTrigger)
    },
  )

  it('requires a user decision for automatic changes that are not silent', async () => {
    const home = scene('home', { proxy: false })
    const homeTrigger = trigger({ automatic: true })
    store.state.scenes.set('home', home)
    readContext.mockResolvedValue(context(['home']))
    preview.mockResolvedValue(plan({ proxy: false }))

    start([homeTrigger])
    await flush()

    expect(apply).not.toHaveBeenCalled()
    expect(successNotice).not.toHaveBeenCalled()
    expect(store.state.session.suggestion).toBe(homeTrigger)
  })

  it('applies a safe silent automatic change', async () => {
    const home = scene('home', { strategy: 'stable' })
    const homeTrigger = trigger({ automatic: true })
    store.state.scenes.set('home', home)
    readContext.mockResolvedValue(context(['home']))
    preview.mockResolvedValue(plan({ strategy: 'stable' }))
    apply.mockResolvedValue('applied')

    start([homeTrigger])
    await flush()

    expect(apply).toHaveBeenCalledWith(
      { type: 'scene', scene: home },
      plan({ strategy: 'stable' }),
    )
    expect(successNotice).toHaveBeenCalledWith('center.trigger.applied')
    expect(store.state.session.suggestion).toBeNull()
  })
})
