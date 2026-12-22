import { selectNodeForGroup } from 'tauri-plugin-mihomo-api'
import { expect, it, vi } from 'vitest'

import { useProxySelection, useSelectGroupNode } from './use-proxy-selection'

const record = vi.hoisted(() => vi.fn())
const selectManaged = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/use-profiles', () => ({
  useProfiles: () => ({
    current: {
      uid: 'lab',
      smart_group: 'Web',
      relay_groups: { Work: { locked: true } },
    },
  }),
}))
vi.mock('react', () => ({
  useCallback: (callback: unknown) => callback,
  useRef: (current: unknown) => ({ current }),
}))
vi.mock('@/hooks/use-record-selection', () => ({
  useRecordSelection: () => record,
  useForgetSelection: () => vi.fn(),
}))
vi.mock('@/hooks/use-verge', () => ({ useVerge: () => ({ verge: {} }) }))
vi.mock('tauri-plugin-mihomo-api', () => ({
  selectNodeForGroup: vi.fn(),
  unfixedProxy: vi.fn(),
}))
vi.mock('@/services/cmds', () => ({
  syncTrayProxySelection: vi.fn(),
  selectRelayGroupNode: selectManaged,
}))
vi.mock('@/services/notice-service', () => ({ showNotice: { error: vi.fn() } }))
vi.mock('@/services/query-client', () => ({ revalidateQueries: vi.fn() }))

it('applies and records independent group selections while another group is pending', async () => {
  let finishFirst!: () => void
  selectManaged
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve
        }),
    )
    .mockResolvedValueOnce(undefined)
  const firstDone = Promise.withResolvers<void>()
  const secondDone = Promise.withResolvers<void>()
  const firstSuccess = vi.fn(() => firstDone.resolve())
  const secondSuccess = vi.fn(() => secondDone.resolve())
  const first = useProxySelection({ onSuccess: firstSuccess })
  const second = useProxySelection({ onSuccess: secondSuccess })
  first.changeProxy('Group A', 'Node A')
  second.changeProxy('Group B', 'Node B')
  await secondDone.promise
  expect(secondSuccess).toHaveBeenCalledOnce()
  expect(selectManaged).toHaveBeenCalledWith('lab', 'Group B', 'Node B')
  expect(selectManaged).toHaveBeenCalledTimes(2)
  expect(selectNodeForGroup).not.toHaveBeenCalled()
  expect(record).not.toHaveBeenCalled()
  expect(firstSuccess).not.toHaveBeenCalled()
  finishFirst()
  await firstDone.promise
  expect(firstSuccess).toHaveBeenCalledOnce()
  expect(selectManaged).toHaveBeenCalledWith('lab', 'Group A', 'Node A')
})

it('serializes managed selections in the backend, including locked groups and manual routes', async () => {
  record.mockClear()
  selectManaged.mockClear()
  vi.mocked(selectNodeForGroup).mockClear()
  const select = useSelectGroupNode()
  await select('Web', 'DIRECT')
  await select('Work', 'Manual')
  await select('GLOBAL', 'Web')
  expect(selectManaged.mock.calls).toEqual([
    ['lab', 'Web', 'DIRECT'],
    ['lab', 'Work', 'Manual'],
    ['lab', 'GLOBAL', 'Web'],
  ])
  expect(selectNodeForGroup).not.toHaveBeenCalled()
  expect(record).not.toHaveBeenCalled()
  const done = vi.fn()
  selectManaged.mockRejectedValueOnce(new Error('profile changed'))
  await expect(select('Ordinary', 'Old', done)).rejects.toThrow(
    'profile changed',
  )
  expect(done).not.toHaveBeenCalled()
  expect(selectNodeForGroup).not.toHaveBeenCalled()
  expect(record).not.toHaveBeenCalled()
})
