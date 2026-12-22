import type {
  CampusSplit,
  CampusStatus,
  ComponentUpdates,
  ExternalComponent,
  MeshSetupStatus,
  MeshSnapshot,
  NetworkContext,
  NetworkInterfaceView,
  NetworkOverview,
  WindowsSshUpdates,
} from '../src/services/bindings'
import type { Workspace } from '../src/store/workspaces'

export const previewNetwork = {
  campusAuto: true,
  meshConnected: true,
  tun: false,
}

export const previewMeshIdentity = 'a4c03b17'.repeat(8)
const peerId = 'preview-workstation'
const peerIp = '100.87.20.42'
const localIp = '100.87.20.11'
const loadedAt = Date.now()

// Seed the preview's own storage before the workspace store is imported.
export const previewWorkspaces: Workspace[] = [
  {
    id: 'preview-code',
    title: '图像分类实验',
    tool: 'code',
    identity: previewMeshIdentity,
    location: 'D:/Projects/image-classification',
    favorite: true,
    opened: loadedAt - 12 * 60_000,
  },
  {
    id: 'preview-shell',
    title: '实验室工作站',
    tool: 'ssh',
    identity: previewMeshIdentity,
    location: '',
    favorite: true,
    opened: loadedAt - 45 * 60_000,
  },
  {
    id: 'preview-files',
    title: '实验数据与结果',
    tool: 'sftp',
    identity: previewMeshIdentity,
    location: '',
    favorite: true,
    opened: loadedAt - 3 * 3_600_000,
  },
  {
    id: 'preview-desktop',
    title: '远程桌面',
    tool: 'rdp',
    identity: previewMeshIdentity,
    location: '',
    favorite: false,
    opened: null,
  },
]

const versions = {
  tailscale: '1.106.5',
  campus: '2.5.8',
  sshClient: '9.5.0.0',
  sshServer: '9.5.0.0',
  code: '1.110.2',
  extension: '0.123.0',
} satisfies Record<ExternalComponent['id'], string>

const split: CampusSplit = {
  state: 'active',
  routes: 36,
  monitored: 128,
  providers: 4,
  unresolved: 0,
  windows_unresolved: 0,
  campus_unresolved: 0,
  pending: false,
  campus_pending: 0,
  logs_available: true,
  campus_online: true,
  controllable: true,
  counters: {
    switches: 6,
    recoveries: 2,
    failed_switches: 0,
    resource_refreshes: 1,
  },
}

function campusStatus(): CampusStatus {
  const enabled = previewNetwork.campusAuto
  return { enabled, installed: true, stage: enabled ? 'connected' : 'disabled' }
}

function meshSnapshot(): MeshSnapshot {
  const { meshConnected: online, tun } = previewNetwork
  return {
    identity: previewMeshIdentity,
    state: online ? 'running' : 'stopped',
    enabled: true,
    peerId,
    username: 'demo',
    localUser: 'preview',
    local: {
      id: 'preview-laptop',
      name: '随身笔记本',
      os: 'Windows',
      ips: [localIp],
      online,
      path: '',
    },
    peers: [
      {
        id: peerId,
        name: '实验室工作站',
        os: 'Windows',
        ips: [peerIp],
        online,
        path: online ? 'direct' : '',
      },
      {
        id: 'preview-archive',
        name: '资料服务器',
        os: 'Linux',
        ips: ['100.87.20.56'],
        online,
        path: online ? 'relay' : '',
      },
      {
        id: 'preview-spare',
        name: '备用台式机',
        os: 'Windows',
        ips: ['100.87.20.73'],
        online: false,
        path: '',
      },
    ],
    exitNode: false,
    needsIsolation: false,
    tun,
    campus: 'connected',
    sshServer: 'running',
    recovery: 'running',
    unattended: true,
    pairedSsh: true,
    managed: true,
    diagnostics: [],
    route: online ? 'ok' : 'unknown',
    ip: online ? peerIp : null,
    exclusions: online && tun ? [`${peerIp}/32`] : [],
    updatedAt: Date.now() / 1000,
  }
}

export function campusCommand(cmd: string, args: Record<string, any>): unknown {
  const now = Date.now() / 1000
  switch (cmd) {
    case 'get_campus_status':
      return campusStatus()
    case 'set_campus_enabled':
      if (typeof args.enabled !== 'boolean') return undefined
      previewNetwork.campusAuto = args.enabled
      return campusStatus()
    case 'get_campus_route':
      return 'connected'
    case 'control_campus_split':
      if (args.profile !== 'preview') return undefined
      if (args.action === 'resume') split.state = 'active'
      else if (args.action === 'pause') split.state = 'paused'
      else if (args.action === 'fixed') {
        split.state = 'paused'
        split.providers = 0
      } else return undefined
      return { ...split, observed: now }
    case 'get_campus_split':
      return { ...split, observed: now }
    case 'mesh_snapshot':
      return meshSnapshot()
    case 'mesh_setup':
      if (args.action !== 'status') return undefined
      return {
        operation: 'managed',
        stage: 'idle',
        phase: null,
        percent: null,
        elapsedSecs: 0,
        peerId: null,
        code: null,
        remoteUser: null,
        error: null,
        warning: null,
      } satisfies MeshSetupStatus
    case 'mesh_control':
      if (args.action !== 'connect' && args.action !== 'disconnect')
        return undefined
      previewNetwork.meshConnected = args.action === 'connect'
      return null
    case 'mesh_ping':
      return previewNetwork.meshConnected && args.peerId === peerId
        ? 'direct · 8 ms'
        : undefined
    case 'network_context':
      return {
        names: args.networks ? ['示例无线网络'] : [],
        codeOpen: !!args.editor,
      } satisfies NetworkContext
    case 'get_network_overview': {
      const mesh = meshSnapshot()
      return {
        campusEnabled: previewNetwork.campusAuto,
        campus: 'connected',
        meshEnabled: mesh.enabled,
        meshState: mesh.state,
        meshRoute: mesh.route,
        meshOnline: mesh.peers.filter((peer) => peer.online).length,
        meshObservedAt: now,
        campusObservedAt: now,
        observedAt: now,
      } satisfies NetworkOverview
    }
    case 'get_external_components':
      return (Object.keys(versions) as ExternalComponent['id'][]).map(
        (id): ExternalComponent => ({
          id,
          state: 'installed',
          version: versions[id],
          running:
            id === 'tailscale'
              ? previewNetwork.meshConnected
              : id === 'sshServer' || id === 'campus'
                ? true
                : null,
          standalone: false,
        }),
      )
    case 'check_component_updates':
      return {
        tailscale: versions.tailscale,
        campus: versions.campus,
        code: versions.code,
        extension: versions.extension,
      } satisfies ComponentUpdates
    case 'check_windows_ssh_updates':
      return {
        sshClient: 'notListed',
        sshServer: 'notListed',
      } satisfies WindowsSshUpdates
    case 'get_network_interfaces':
      return previewNetwork.meshConnected ? ['Wi-Fi', 'Tailscale'] : ['Wi-Fi']
    case 'get_network_interfaces_info': {
      const interfaces: NetworkInterfaceView[] = [
        { name: 'Wi-Fi', addr: [{ V4: { ip: '192.0.2.11' } }], mac_addr: null },
      ]
      if (previewNetwork.meshConnected)
        interfaces.push({
          name: 'Tailscale',
          addr: [{ V4: { ip: localIp } }],
          mac_addr: null,
        })
      return interfaces
    }
    case 'get_system_hostname':
      return 'preview-laptop'
    default:
      return undefined
  }
}
