import { getComponentSession } from '@/store/component-session'
import { getSceneSession } from '@/store/scenes'
import { beginTask } from '@/store/tasks'
import {
  getLaunch,
  setLaunch,
  type Tool,
  type Workspace,
  validWorkspace,
  workspaces,
} from '@/store/workspaces'
import { openExternalUrl } from '@/utils/open-external-url'

import type {
  ExternalComponent,
  ExternalComponentId,
  MeshSnapshot,
} from './bindings'
import { getExternalComponents, meshSnapshot, openRemoteProject } from './cmds'
import { meshStatusKey } from './mesh'
import { mutate } from './mutate'

const requirements: Record<Tool, ExternalComponentId[]> = {
  code: ['tailscale', 'sshClient', 'code', 'extension'],
  ssh: ['tailscale', 'sshClient'],
  sftp: ['tailscale', 'sshClient'],
  rdp: ['tailscale'],
  web: [],
}
export function missingComponents(tool: Tool, installed: ExternalComponent[]) {
  return requirements[tool].filter(
    (id) =>
      !installed.some((item) => item.id === id && item.state === 'installed'),
  )
}

export function verifyWorkspace(item: Workspace, mesh: MeshSnapshot | null) {
  if (!mesh || !mesh.peerId || !mesh.identity) return 'device'
  if (
    mesh.identity !== item.identity ||
    (item.tool !== 'rdp' && !mesh.username)
  )
    return 'account'
  if (
    mesh.state !== 'running' ||
    !mesh.peers.some((p) => p.id === mesh.peerId && p.online)
  )
    return 'offline'
  if (mesh.route !== 'ok' || !mesh.ip || mesh.exitNode || mesh.needsIsolation)
    return 'route'
  return null
}

function unavailable() {
  const component = getComponentSession().pending
  return (
    getSceneSession().applying ||
    (component && component !== 'check' && component !== 'refresh')
  )
}

export async function openWorkspace(item: Workspace) {
  if (getLaunch()?.status === 'opening') return
  const task = beginTask('workspace')
  const id = item.id
  const blocked = (
    status:
      | 'component'
      | 'inventory'
      | 'unavailable'
      | 'device'
      | 'account'
      | 'route'
      | 'offline'
      | 'busy'
      | 'failed',
    missing?: ExternalComponentId[],
  ) => {
    task.finish(status === 'busy' ? 'busy' : 'failed')
    setLaunch({ id, status, missing })
  }
  if (!validWorkspace(item) || !workspaces.get().includes(item))
    return blocked('failed')
  setLaunch({ id, status: 'opening' })
  try {
    if (item.tool === 'web') {
      await mutate(() => openExternalUrl(item.location), {
        id: 'workspace-url',
        errorNotice: false,
      })
    } else {
      if (unavailable()) return blocked('busy')
      const [inventory, device] = await Promise.all([
        getExternalComponents().catch(() => null),
        meshSnapshot(true).catch(() => null),
      ])
      if (
        !inventory ||
        requirements[item.tool].some(
          (id) =>
            !inventory.some((row) => row.id === id && row.state !== 'unknown'),
        )
      )
        return blocked('inventory')
      const missing = missingComponents(item.tool, inventory)
      if (missing.length) return blocked('component', missing)
      if (!device) return blocked('unavailable')
      const issue = verifyWorkspace(item, device)
      const peer = device?.peerId
      if (issue || !peer) return blocked(issue ?? 'device')
      if (unavailable() || !workspaces.get().includes(item))
        return blocked('busy')
      const launched = await mutate(
        () =>
          openRemoteProject(
            peer,
            item.identity,
            item.tool,
            item.location || null,
          ),
        { id: meshStatusKey, errorNotice: false },
      )
      if (!launched.ok) return blocked('busy')
    }
    const stored = workspaces.update((rows) =>
      rows.map((row) => (row === item ? { ...row, opened: Date.now() } : row)),
    )
    task.finish('completed')
    setLaunch({ id, status: stored ? 'started' : 'noStorage' })
  } catch {
    blocked('failed')
  }
}
