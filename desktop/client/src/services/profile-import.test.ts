import { beforeEach, expect, it, vi } from 'vitest'

import { clearFinishedTasks, getTasks } from '@/store/tasks'

import { importProfile } from './cmds'
import { importSubscription } from './profile-import'

vi.mock('./cmds', () => ({ importProfile: vi.fn() }))
vi.mock('./notice-service', () => ({
  errorDetail: (error: Error) => error.message,
  showNotice: { info: vi.fn(), error: vi.fn() },
}))
vi.mock('./query-client', () => ({ revalidateQueries: vi.fn() }))

beforeEach(() => {
  clearFinishedTasks()
  vi.resetAllMocks()
})

it('reports the final result of a retried profile import as one task', async () => {
  vi.mocked(importProfile)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce('private id')
  const url = 'https://example.invalid/private'
  expect(await importSubscription(url)).toEqual({ ok: true, value: 'proxy' })
  expect(importProfile).toHaveBeenNthCalledWith(2, url, {
    with_proxy: false,
    self_proxy: true,
  })
  expect(getTasks()).toMatchObject([
    { kind: 'profileImport', status: 'completed' },
  ])
  expect(JSON.stringify(getTasks())).not.toContain('private')
})

it('retains the existing legacy TLS rejection without a retry', async () => {
  vi.mocked(importProfile).mockRejectedValueOnce(new Error('Legacy TLS'))
  await expect(importSubscription('https://example.invalid')).rejects.toThrow(
    'Legacy TLS',
  )
  expect(importProfile).toHaveBeenCalledOnce()
  expect(getTasks()).toMatchObject([{ status: 'failed' }])
})
