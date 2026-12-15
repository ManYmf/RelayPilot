import { expect, it, vi } from 'vitest'

import { beginTask, clearFinishedTasks, getTasks } from '@/store/tasks'

import { mutate } from './mutate'

vi.mock('@/services/notice-service', () => ({
  showNotice: { error: vi.fn(), warning: vi.fn(), success: vi.fn() },
}))
vi.mock('@/services/query-client', () => ({ revalidateQueries: vi.fn() }))

it('executes every queued setting write even when its predecessor fails', async () => {
  let reject!: (error: Error) => void
  const first = mutate(
    () =>
      new Promise<void>((_resolve, rejectFirst) => {
        reject = rejectFirst
      }),
    { id: 'patch-verge-config', task: 'profileImport', errorNotice: false },
  ).catch((error) => error)
  const writeSecond = vi.fn().mockResolvedValue(undefined)
  const onFulfilled = vi.fn()
  const second = mutate(writeSecond, {
    id: 'patch-verge-config',
    task: 'profileImport',
    onFulfilled,
    errorNotice: false,
  })
  expect(writeSecond).not.toHaveBeenCalled()
  expect(getTasks().map((task) => task.status)).toEqual(['queued', 'running'])
  const other = await mutate(async () => null, {
    id: 'mesh',
    task: 'meshControl',
  })
  expect(other.ok).toBe(true)
  clearFinishedTasks()
  expect(getTasks()).toHaveLength(2)
  const error = new Error('first write failed')
  reject(error)
  expect(await first).toBe(error)
  expect(await second).toEqual({ ok: true, value: undefined })
  expect(writeSecond).toHaveBeenCalledOnce()
  expect(onFulfilled).toHaveBeenCalledOnce()
  expect(getTasks().map((task) => task.status)).toEqual(['completed', 'failed'])
  expect(getTasks()[0].startedAt).toBeDefined()
})

it('records failed, busy and completed outcomes without arguments or failures', async () => {
  clearFinishedTasks()
  const failure = new Error('mesh control rejected')
  const payload = { secret: 'profile payload' }

  await expect(
    mutate(() => Promise.reject(failure), {
      id: 'private-resource',
      task: 'meshControl',
      errorNotice: false,
    }),
  ).rejects.toBe(failure)
  await expect(
    mutate(async () => ({ status: 'busy' as const }), {
      id: 'profile-busy',
      task: 'profileImport',
    }),
  ).resolves.toEqual({ ok: false, value: { status: 'busy' } })
  await expect(
    mutate(async () => payload, { id: 'profile-done', task: 'profileImport' }),
  ).resolves.toEqual({ ok: true, value: payload })

  const tasks = getTasks()
  expect(tasks.map(({ kind, status }) => ({ kind, status }))).toEqual([
    { kind: 'profileImport', status: 'completed' },
    { kind: 'profileImport', status: 'busy' },
    { kind: 'meshControl', status: 'failed' },
  ])
  for (const task of tasks) {
    expect(task).toEqual({
      id: expect.any(Number),
      kind: expect.any(String),
      status: expect.any(String),
      createdAt: expect.any(Number),
      startedAt: expect.any(Number),
      finishedAt: expect.any(Number),
    })
  }
  expect(JSON.stringify(tasks)).not.toContain('private-resource')
  expect(JSON.stringify(tasks)).not.toContain(failure.message)
  expect(JSON.stringify(tasks)).not.toContain(payload.secret)
})

it('bounds finished history without evicting live work or logging untracked reads', async () => {
  clearFinishedTasks()
  await mutate(async () => null, { id: 'untracked' })
  expect(getTasks()).toHaveLength(0)
  const first = beginTask('check')
  for (let i = 0; i < 50; i++) beginTask('profileUpdate').finish('completed')
  expect(getTasks()).toHaveLength(41)
  clearFinishedTasks()
  expect(getTasks()).toMatchObject([{ kind: 'check', status: 'running' }])
  first.finish('partial')
  expect(getTasks()[0].status).toBe('partial')
})
