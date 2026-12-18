import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { MeshSetupStatus } from '@/services/bindings'
import { getMeshSetup, runMeshSetup } from '@/services/mesh'

import { runSetup } from './mesh-setup'
import { clearFinishedTasks, getTasks } from './tasks'

vi.mock('@/services/mesh', () => ({
  getMeshSetup: vi.fn(),
  runMeshSetup: vi.fn(),
  meshStatusKey: 'mesh',
}))
vi.mock('@/services/query-client', () => ({ revalidateQuery: vi.fn() }))

function status(stage: string, error: string | null = null): MeshSetupStatus {
  return {
    operation: 'pair',
    warning: null,
    stage,
    phase: null,
    percent: null,
    elapsedSecs: 0,
    peerId: 'private peer',
    remoteUser: 'private user',
    code: '12345678',
    error,
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  clearFinishedTasks()
})
afterEach(() => {
  vi.useRealTimers()
})

it('ignores a stale status read after confirmation, tracking one job to completion off-page', async () => {
  let resolve!: (value: MeshSetupStatus) => void
  vi.mocked(getMeshSetup)
    .mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    .mockResolvedValueOnce(status('done'))
  vi.mocked(runMeshSetup)
    .mockResolvedValueOnce({ ok: true, value: status('verify') })
    .mockResolvedValueOnce({ ok: true, value: status('confirming') })
  await runSetup('pair', 'private peer', 'private user')
  expect(getTasks()[0].status).toBe('confirming')
  await vi.advanceTimersByTimeAsync(1000)
  await runSetup('confirm', 'private peer', '12345678')
  resolve(status('verify'))
  await vi.advanceTimersByTimeAsync(1)
  expect(getTasks()[0].status).toBe('running')
  expect(JSON.stringify(getTasks())).not.toMatch(/private|12345678/)
  await vi.advanceTimersByTimeAsync(3000)
  expect(getTasks()).toMatchObject([{ status: 'completed' }])
  expect(getMeshSetup).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

it.each([
  ['已取消配对。', 'cancelled'],
  ['rollback failed', 'failed'],
])(
  'waits for rollback after cancellation and reports %s accurately',
  async (error, expected) => {
    vi.mocked(runMeshSetup).mockResolvedValue({
      ok: true,
      value: status('verify'),
    })
    vi.mocked(getMeshSetup).mockResolvedValueOnce(status('error', error))
    await runSetup('pair')
    await runSetup('cancel')
    expect(getTasks()[0].status).toBe('running')
    await vi.advanceTimersByTimeAsync(1000)
    expect(getTasks()).toMatchObject([{ status: expected }])
    expect(vi.getTimerCount()).toBe(0)
  },
)

it('does not poll indefinitely after losing contact with an unattended job', async () => {
  vi.mocked(runMeshSetup).mockResolvedValueOnce({
    ok: true,
    value: status('applying'),
  })
  vi.mocked(getMeshSetup).mockRejectedValue(new Error('offline'))
  await runSetup('start')
  await vi.advanceTimersByTimeAsync(30000)
  expect(getMeshSetup).toHaveBeenCalledTimes(3)
  expect(getTasks()[0].status).toBe('unverified')
  expect(vi.getTimerCount()).toBe(0)
})

it('tracks a single cancellable SSH launch without exposing the peer or opening a pairing confirmation', async () => {
  const waiting = {
    ...status('connecting'),
    operation: 'connectSsh' as const,
    phase: 'waitingPeer' as const,
    code: null,
  }
  vi.mocked(runMeshSetup).mockResolvedValue({ ok: true, value: waiting })
  vi.mocked(getMeshSetup).mockResolvedValueOnce({
    ...waiting,
    stage: 'error',
    error: '已取消连接。',
  })
  await runSetup('connectSsh', 'private peer', null, null, 'private binding')
  await runSetup('connectSsh', 'private peer', null, null, 'private binding')
  expect(runMeshSetup).toHaveBeenCalledTimes(1)
  expect(getTasks()).toMatchObject([{ kind: 'meshLaunch', status: 'running' }])
  expect(JSON.stringify(getTasks())).not.toContain('private')
  await runSetup('cancel')
  await vi.advanceTimersByTimeAsync(1000)
  expect(getTasks()).toMatchObject([{ status: 'cancelled' }])
  expect(vi.getTimerCount()).toBe(0)
})
