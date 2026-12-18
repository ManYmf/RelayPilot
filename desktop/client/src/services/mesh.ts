import { writeText } from '@tauri-apps/plugin-clipboard-manager'

import { expireDiagnosis } from '@/store/diagnostics'

import {
  meshConfigure,
  meshControl,
  meshLaunch,
  meshPing,
  meshSnapshot,
  meshSetup,
} from './cmds'
import { mutate } from './mutate'

export type MeshAction =
  | 'install'
  | 'isolate'
  | 'login'
  | 'connect'
  | 'disconnect'
  | 'autostart'
  | 'manual'

export type RemoteTool = 'ssh' | 'code' | 'sftp'

export const meshStatusKey = 'relaypilot-mesh-status'
export const getMeshSnapshot = meshSnapshot
export const getMeshSetup = () => meshSetup('status', null, null, null, null)

export type SetupAction =
  | 'pair'
  | 'pairStandalone'
  | 'start'
  | 'connectSsh'
  | 'enableRecovery'
  | 'disableRecovery'
  | 'undo'
  | 'confirm'
  | 'cancel'
export const runMeshSetup = (
  action: SetupAction,
  peerId: string | null = null,
  userOrCode: string | null = null,
  recovery: boolean | null = null,
  identity: string | null = null,
) =>
  mutate(() => meshSetup(action, peerId, userOrCode, recovery, identity), {
    id: 'relaypilot-mesh-setup',
    onFulfilled: expireDiagnosis,
  })

const options = { id: meshStatusKey, revalidate: [meshStatusKey] }

export const controlMesh = (action: MeshAction, server: string | null = null) =>
  mutate(() => meshControl(action, server), {
    ...options,
    onFulfilled: expireDiagnosis,
    // The shared installer tracks the entire operation through verification.
    task: action === 'install' ? undefined : 'meshControl',
  })

export const configureMesh = (
  enabled: boolean,
  peerId: string | null,
  username: string,
) =>
  mutate(() => meshConfigure(enabled, peerId, username), {
    ...options,
    onFulfilled: expireDiagnosis,
    task: 'meshConfigure',
    successNotice: 'shared.feedback.notifications.saved',
  })

export const launchRemote = (kind: RemoteTool, peerId: string) =>
  mutate(() => meshLaunch(kind, peerId), {
    id: meshStatusKey,
    task: 'meshLaunch',
  })

export const pingRemote = (peerId: string) =>
  mutate(() => meshPing(peerId), { ...options, task: 'meshPing' })

export const copyMeshIp = (ip: string) =>
  mutate(() => writeText(ip), {
    id: 'clipboard',
    successNotice: 'connections.mesh.copied',
  })
