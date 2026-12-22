import { beforeEach, expect, it, vi } from 'vitest'

import { getSceneSession } from '@/store/scenes'
import { unchanged } from '@/utils/scene-plan'

import type { NetworkControls } from './bindings'
import type { applyNetworkChange, getNetworkControls } from './cmds'
import { changeConnection } from './connections'

const api = vi.hoisted(() => ({
  getNetworkControls: vi.fn<typeof getNetworkControls>(),
  applyNetworkChange: vi.fn<typeof applyNetworkChange>(),
  patchVergeConfig: vi.fn(),
  refresh: vi.fn(),
  platform: vi.fn(),
}))
vi.mock('./cmds', () => api)
vi.mock('./query-client', () => ({ revalidateQueries: api.refresh }))
vi.mock('./notice-service', () => ({ showNotice: { error: vi.fn() } }))
vi.mock('tauri-plugin-mihomo-api', () => ({ closeAllConnections: vi.fn() }))
vi.mock('@/utils/get-system', () => ({ default: api.platform }))
vi.mock('i18next', async () => {
  const { keyFromSelector } =
    await vi.importActual<typeof import('i18next')>('i18next')
  return { default: { t: keyFromSelector } }
})

const before: NetworkControls = {
  profile: 'work',
  smartGroup: true,
  proxy: false,
  owner: 'merged',
  tun: true,
  coreReady: false,
  tunReady: false,
  mode: 'rule',
  strategy: 'balanced',
  campusAuto: false,
  campusInstalled: false,
  mesh: null,
  meshScope: null,
}

beforeEach(() => {
  vi.resetAllMocks()
  api.platform.mockReturnValue('windows')
  api.applyNetworkChange.mockResolvedValue('applied')
  api.getNetworkControls.mockResolvedValue(before)
})

it('uses the observed proxy even with a stopped core and a stale preference', async () => {
  const pending = changeConnection(
    { enable_system_proxy: false },
    { expected: before },
  )
  expect(getSceneSession().applying).toBe(true)
  await expect(changeConnection({ enable_tun_mode: false })).rejects.toThrow(
    'center.result.busy',
  )
  await pending
  expect(api.applyNetworkChange).toHaveBeenCalledExactlyOnceWith(before, {
    ...unchanged,
    proxy: false,
  })
  expect(api.patchVergeConfig).not.toHaveBeenCalled()
  expect(getSceneSession().applying).toBe(false)
})

it.each(['legacy', 'unknown', 'other'] as const)(
  'refuses to replace a %s proxy after service restart',
  async (owner) => {
    api.getNetworkControls.mockResolvedValueOnce({ ...before, owner })
    await expect(
      changeConnection({ enable_system_proxy: true }),
    ).rejects.toThrow('center.block.owner')
    expect(api.applyNetworkChange).not.toHaveBeenCalled()
    expect(api.patchVergeConfig).not.toHaveBeenCalled()
  },
)

it('does not restore a TUN request on another profile', async () => {
  await expect(
    changeConnection({ enable_tun_mode: true }, { profile: 'previous' }),
  ).rejects.toThrow('center.result.outdated')
  expect(api.applyNetworkChange).not.toHaveBeenCalled()
})

it('refreshes both caches and releases the controls even after a failed readback', async () => {
  api.applyNetworkChange.mockResolvedValueOnce('review')
  api.refresh.mockRejectedValueOnce(new Error('refresh'))
  await expect(changeConnection({ enable_tun_mode: false })).rejects.toThrow(
    'center.result.review',
  )
  expect(api.refresh).toHaveBeenCalledWith(
    expect.arrayContaining([['relaypilot-controls']]),
  )
  expect(api.refresh).toHaveBeenCalledWith(
    expect.arrayContaining([['getVergeConfig']]),
  )
  expect(getSceneSession().applying).toBe(false)
})

it('preserves the native patch path on other platforms', async () => {
  api.platform.mockReturnValue('macos')
  await changeConnection({ enable_tun_mode: true })
  expect(api.patchVergeConfig).toHaveBeenCalledWith({ enable_tun_mode: true })
  expect(api.getNetworkControls).not.toHaveBeenCalled()
  expect(api.applyNetworkChange).not.toHaveBeenCalled()
})
