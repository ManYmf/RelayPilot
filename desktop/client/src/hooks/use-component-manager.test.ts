import { useState } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'

import { TailscaleInstallDialog } from '@/components/shared/tailscale-install-dialog'
import {
  checkComponentUpdates,
  checkWindowsSshUpdates,
  getExternalComponents,
  manageExternalComponent,
} from '@/services/cmds'
import { controlMesh } from '@/services/mesh'
import { useQuery } from '@/services/query-client'
import { getComponentSession, updateSession } from '@/store/component-session'
import { clearFinishedTasks, getTasks } from '@/store/tasks'

import { useComponentManager } from './use-component-manager'

const refetch = vi.hoisted(() => vi.fn())
const editor = vi.hoisted(() => ({
  id: 'code' as const,
  state: 'installed' as const,
  version: '1.1.0',
  standalone: false,
  running: null,
}))
const sshClient = vi.hoisted(() => ({ ...editor, id: 'sshClient' as const }))
const campus = vi.hoisted(() => ({ ...editor, id: 'campus' as const }))
vi.mock('react', () => ({
  useState: vi.fn(),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) =>
    snapshot(),
}))
vi.mock('react-router', () => ({ useNavigate: vi.fn() }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('@mui/material', () => ({
  Dialog: 'dialog',
  DialogTitle: 'h2',
  DialogContent: 'div',
  DialogActions: 'footer',
  Typography: 'p',
  Button: 'button',
}))
vi.mock('@/services/query-client', () => ({
  fetchCacheData: (_key: string, read: () => Promise<unknown>) => read(),
  useQuery: vi.fn(() => ({
    refetch,
    data: [editor, campus, sshClient],
    mutate: (read: () => Promise<unknown>) => read(),
  })),
}))
vi.mock('@/services/notice-service', () => ({ showNotice: { error: vi.fn() } }))
vi.mock('@/services/cmds', () => ({
  getExternalComponents: vi.fn(),
  checkComponentUpdates: vi.fn(),
  checkWindowsSshUpdates: vi.fn(),
  manageExternalComponent: vi.fn(),
}))
vi.mock('@/services/mesh', () => ({ controlMesh: vi.fn() }))

beforeEach(() => {
  vi.clearAllMocks()
  clearFinishedTasks()
  updateSession({
    updates: undefined,
    sshUpdates: undefined,
    report: null,
    scanFailed: false,
  })
  vi.mocked(useState).mockReturnValue([false, vi.fn()])
})

it('keeps the inventory local and checks versions only on request', async () => {
  const manager = useComponentManager(true)
  expect(useQuery).toHaveBeenCalledWith(
    expect.objectContaining({
      queryFn: getExternalComponents,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: false,
    }),
  )
  expect(vi.mocked(useQuery).mock.calls[0][0].refetchInterval).toBeUndefined()
  vi.mocked(getExternalComponents).mockResolvedValueOnce([
    editor,
    campus,
    sshClient,
  ])
  await manager.refresh()
  expect(getTasks()[0].status).toBe('completed')
  expect(manageExternalComponent).not.toHaveBeenCalled()
  expect(checkComponentUpdates).not.toHaveBeenCalled()
  expect(checkWindowsSshUpdates).not.toHaveBeenCalled()
  expect(controlMesh).not.toHaveBeenCalled()
  vi.mocked(checkWindowsSshUpdates).mockResolvedValueOnce({
    sshClient: 'available',
    sshServer: 'notListed',
  })
  vi.mocked(checkComponentUpdates).mockRejectedValueOnce(new Error('offline'))
  await manager.check()
  expect(checkComponentUpdates).toHaveBeenCalledOnce()
  expect(manageExternalComponent).not.toHaveBeenCalled()
  expect(getComponentSession().sshUpdates).toEqual({
    sshClient: 'available',
    sshServer: 'notListed',
  })
  expect(getComponentSession().updates).toEqual({
    tailscale: null,
    code: null,
    campus: null,
    extension: null,
  })
})

it('shows application and extension versions before Windows Update finishes', async () => {
  const versions = {
    campus: '2.5.16.31',
    tailscale: null,
    code: '1.101.0',
    extension: '0.120.0',
  }
  vi.mocked(checkComponentUpdates).mockResolvedValueOnce(versions)
  let fail!: (error: Error) => void
  vi.mocked(checkWindowsSshUpdates).mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = reject
    }),
  )
  const manager = useComponentManager(true)
  const checking = manager.check()
  const remounted = useComponentManager(true)
  expect(remounted.checking).toBe(true)
  await remounted.check()
  expect(getTasks()).toHaveLength(1)
  expect(getTasks()[0].status).toBe('running')
  expect(checkComponentUpdates).toHaveBeenCalledOnce()
  expect(checkWindowsSshUpdates).toHaveBeenCalledOnce()
  await vi.waitFor(() =>
    expect(useComponentManager(true).updates).toEqual(versions),
  )
  expect(getComponentSession().sshUpdates).toBeUndefined()
  expect(manageExternalComponent).not.toHaveBeenCalled()
  fail(new Error('offline'))
  await checking
  expect(getTasks()[0].status).toBe('partial')
  expect(useComponentManager(true).busy).toBe(false)
  expect(getComponentSession().sshUpdates).toEqual({
    sshClient: 'unavailable',
    sshServer: 'unavailable',
  })
  expect(useComponentManager(true).updates).toEqual(versions)
  expect(manageExternalComponent).not.toHaveBeenCalled()
})

it('skips Windows Update when only a paired standalone SSH server is installed', async () => {
  const inventory = vi.mocked(useQuery).getMockImplementation()
  if (!inventory) throw new Error('Missing inventory mock')
  vi.mocked(useQuery).mockImplementationOnce((options) => ({
    ...inventory(options),
    data: [editor, { ...sshClient, id: 'sshServer', standalone: true }],
  }))
  vi.mocked(checkComponentUpdates).mockResolvedValueOnce({
    campus: null,
    code: null,
    extension: null,
    tailscale: null,
  })
  await useComponentManager(true).check()
  expect(checkComponentUpdates).toHaveBeenCalledOnce()
  expect(checkWindowsSshUpdates).not.toHaveBeenCalled()
})

it('installs only on confirmation and checks the local result before closing', async () => {
  vi.mocked(controlMesh).mockResolvedValueOnce({ ok: true, value: null })
  const item = {
    ...editor,
    id: 'tailscale' as const,
    state: 'missing' as const,
    version: null,
  }
  vi.mocked(getExternalComponents).mockResolvedValueOnce([
    { ...item, state: 'partial' },
  ])
  const onClose = vi.fn()
  const dialog = TailscaleInstallDialog({
    disabled: false,
    onClose,
  })
  expect(controlMesh).not.toHaveBeenCalled()
  const [, , actions] = dialog.props.children
  const [, confirm] = actions.props.children
  confirm.props.onClick()
  await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  expect(controlMesh).toHaveBeenCalledWith('install')
  expect(getExternalComponents).toHaveBeenCalledOnce()
  expect(getTasks()[0]).toMatchObject({
    kind: 'install',
    component: 'tailscale',
    status: 'unverified',
  })
  expect(getComponentSession().report).toEqual(
    expect.objectContaining({ result: 'unverified' }),
  )
  expect(checkComponentUpdates).not.toHaveBeenCalled()
})

it('allows only one pending command and never verifies a failed inventory read from cached data', async () => {
  vi.mocked(manageExternalComponent).mockResolvedValueOnce('completed')
  vi.mocked(getExternalComponents).mockRejectedValueOnce(new Error('offline'))
  const { manage, check } = useComponentManager(true)
  const update = manage({ item: editor, name: 'VS Code', action: 'update' })
  await Promise.all([
    update,
    manage({ item: editor, name: 'VS Code', action: 'uninstall' }),
    check(),
  ])
  expect(manageExternalComponent).toHaveBeenCalledOnce()
  expect(manageExternalComponent).toHaveBeenCalledWith('code', 'update', false)
  expect(checkComponentUpdates).not.toHaveBeenCalled()
  expect(getTasks()[0].status).toBe('unverified')
  expect(getComponentSession().report).toEqual({
    name: 'VS Code',
    result: 'unverified',
    stale: true,
  })
})

it.each([undefined, true])(
  'uses the confirmed aTrust installer choice %s without checking feeds',
  async (local) => {
    vi.mocked(manageExternalComponent).mockResolvedValueOnce('upToDate')
    vi.mocked(getExternalComponents).mockResolvedValueOnce([campus])
    const { manage } = useComponentManager(true)
    await manage({ item: campus, name: 'aTrust', action: 'update' }, local)
    expect(manageExternalComponent).toHaveBeenCalledWith(
      'campus',
      'update',
      local ?? false,
    )
    expect(checkComponentUpdates).not.toHaveBeenCalled()
    expect(getComponentSession().report).toEqual({
      name: 'aTrust',
      result: 'upToDate',
      stale: false,
    })
  },
)

it('rejects local files for aTrust removal or any unrelated component', async () => {
  const { manage } = useComponentManager(true)
  await manage({ item: campus, name: 'aTrust', action: 'uninstall' }, true)
  await manage({ item: editor, name: 'VS Code', action: 'update' }, true)
  expect(manageExternalComponent).not.toHaveBeenCalled()
})

it('does not schedule local detection on unsupported systems', () => {
  useComponentManager(false)
  expect(useQuery).toHaveBeenCalledWith(
    expect.objectContaining({ enabled: false }),
  )
  expect(checkComponentUpdates).not.toHaveBeenCalled()
  expect(checkWindowsSshUpdates).not.toHaveBeenCalled()
  expect(controlMesh).not.toHaveBeenCalled()
})

it('keeps stale inventory disabled until an explicit fresh read succeeds', async () => {
  vi.mocked(getExternalComponents).mockRejectedValueOnce(
    new Error('scan failed'),
  )
  await useComponentManager(true).refresh()
  expect(getTasks()[0].status).toBe('failed')
  const returned = useComponentManager(true)
  expect(returned.scanFailed).toBe(true)
  await returned.manage({ item: editor, name: 'VS Code', action: 'uninstall' })
  expect(manageExternalComponent).not.toHaveBeenCalled()
  vi.mocked(getExternalComponents).mockResolvedValueOnce([editor])
  await returned.refresh()
  expect(useComponentManager(true).scanFailed).toBe(false)
})
