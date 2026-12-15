import type {
  DnsCheck,
  ExternalComponent,
  IProfiles,
  MeshSnapshot,
  NetworkControls,
  VisualRoute,
} from '@/services/bindings'

export const checks = [
  'network',
  'core',
  'profile',
  'proxy',
  'tun',
  'campus',
  'mesh',
  'components',
  'routing',
  'dns',
  'peer',
] as const
export type Check = (typeof checks)[number]
export type Severity = 'ok' | 'off' | 'attention' | 'unknown'
export type Reason =
  | 'available'
  | 'unknown'
  | 'off'
  | 'offline'
  | 'noProfile'
  | 'expired'
  | 'quota'
  | 'unavailable'
  | 'managed'
  | 'mismatch'
  | 'other'
  | 'conflict'
  | 'unpaired'
  | 'partial'
  | 'missing'
  | 'removed'
  | 'inactive'
  | 'resolved'
  | 'noAddress'
  | 'reachable'
  | 'noReply'
  | 'notReady'
  | 'changed'
export type CheckRow = {
  check: Check
  state: Severity
  reason: Reason
  repair?: 'proxyOn' | 'proxyOff' | 'tunOff'
  ms?: number
  families?: string
}
export type Report = { time: number; rows: CheckRow[] }

type Inputs = {
  online: boolean
  controls: NetworkControls | null
  profiles: IProfiles | null
  mesh: MeshSnapshot | null
  campus: string | null
  components: ExternalComponent[] | null
  routes: VisualRoute[] | null
  groups: string[] | null
  dns?: DnsCheck | null
  peer?: 'ok' | 'unavailable' | 'failed'
}

export function networkReport(input: Inputs, time: number): Report {
  const {
    online,
    controls,
    profiles,
    mesh,
    campus,
    components,
    routes,
    groups,
    dns,
    peer,
  } = input
  const rows: CheckRow[] = []
  const row = (
    check: Check,
    state: Severity,
    reason: Reason,
    repair?: CheckRow['repair'],
  ) => rows.push({ check, state, reason, repair })
  const unknown = (check: Check) => row(check, 'unknown', 'unknown')
  const ok = (check: Check) => row(check, 'ok', 'available')
  const off = (check: Check) => row(check, 'off', 'off')
  row('network', online ? 'ok' : 'attention', online ? 'available' : 'offline')
  if (!controls) unknown('core')
  else if (!controls.coreReady) row('core', 'attention', 'notReady')
  else ok('core')
  const current = profiles?.items?.find(
    (item) => item.uid && item.uid === profiles.current,
  )
  const extra = current?.extra
  const changed =
    controls && profiles && (current?.uid ?? null) !== controls.profile
  if (!profiles) unknown('profile')
  else if (changed) row('profile', 'unknown', 'changed')
  else if (!current) row('profile', 'attention', 'noProfile')
  else if (extra && extra.expire > 0 && extra.expire * 1000 <= time)
    row('profile', 'attention', 'expired')
  else if (
    extra &&
    extra.total > 0 &&
    extra.download + extra.upload >= extra.total
  )
    row('profile', 'attention', 'quota')
  else ok('profile')
  if (!controls || controls.owner === 'unknown') unknown('proxy')
  else if (controls.owner !== 'merged' && controls.owner !== 'disabled')
    row('proxy', 'attention', 'other')
  else if ((controls.owner === 'merged') !== controls.proxy) {
    row(
      'proxy',
      'attention',
      'mismatch',
      controls.proxy && controls.coreReady && !changed && current
        ? 'proxyOn'
        : 'proxyOff',
    )
  } else if (controls.proxy && !controls.coreReady)
    row('proxy', 'attention', 'notReady', 'proxyOff')
  else if (controls.proxy) row('proxy', 'ok', 'managed')
  else off('proxy')

  const collision = campus === 'conflict' || mesh?.route === 'conflict'
  if (!controls) unknown('tun')
  else if (!controls.tun) off('tun')
  else if (!controls.tunReady || !controls.coreReady)
    row('tun', 'attention', 'unavailable')
  else if (collision) row('tun', 'attention', 'conflict', 'tunOff')
  else ok('tun')
  if (campus === 'conflict') row('campus', 'attention', 'conflict')
  else if (campus === 'connected') ok('campus')
  else if (controls?.campusAuto && !controls.campusInstalled)
    row('campus', 'attention', 'missing')
  else if (campus === 'inactive') row('campus', 'off', 'inactive')
  else unknown('campus')

  if (!mesh) unknown('mesh')
  else if (mesh.exitNode || mesh.needsIsolation || mesh.route === 'conflict')
    row('mesh', 'attention', 'conflict')
  else if (mesh.peerId) {
    if (
      mesh.state !== 'running' ||
      !mesh.peers.some((p) => p.id === mesh.peerId && p.online)
    )
      row('mesh', 'attention', 'offline')
    else if (!mesh.ip || mesh.route !== 'ok')
      row('mesh', 'attention', 'unavailable')
    else ok('mesh')
  } else if (mesh.state === 'running') row('mesh', 'off', 'unpaired')
  else if (mesh.state === 'missing' || mesh.state === 'stopped') off('mesh')
  else unknown('mesh')

  if (
    !components ||
    components.length !== 6 ||
    components.some((c) => c.state === 'unknown')
  )
    unknown('components')
  else if (components.some((c) => c.state === 'partial'))
    row('components', 'attention', 'partial')
  else ok('components')
  const enabled = routes?.filter((r) => r.enabled)
  if (changed || !enabled || !controls) unknown('routing')
  else if (!enabled.length) off('routing')
  else if (!groups) unknown('routing')
  else if (
    enabled.some(
      (entry) => !['DIRECT', 'REJECT', ...groups].includes(entry.target),
    )
  ) {
    row('routing', 'attention', 'removed')
  } else if (controls.mode !== 'rule') row('routing', 'attention', 'inactive')
  else ok('routing')
  if (dns !== undefined) {
    if (dns && (dns.ipv4 || dns.ipv6)) {
      rows.push({
        check: 'dns',
        state: 'ok',
        reason: 'resolved',
        ms: dns.elapsedMs,
        families: [dns.ipv4 && 'IPv4', dns.ipv6 && 'IPv6']
          .filter(Boolean)
          .join(' + '),
      })
    } else row('dns', 'attention', 'noAddress')
  }
  if (peer !== undefined) {
    if (peer === 'ok') row('peer', 'ok', 'reachable')
    else if (peer === 'failed') row('peer', 'attention', 'noReply')
    else row('peer', 'unknown', 'unavailable')
  }
  return { rows, time }
}

// Only fixed enum values and timestamps are exported. No targets, workspace
// names, IPs, device IDs, subscription metadata, OS strings, or error messages.
export function exportSummary(report: Report) {
  return JSON.stringify(
    {
      schema: 1,
      checkedAt: new Date(report.time).toISOString(),
      checks: report.rows.map(({ check, state, reason }) => ({
        check,
        state,
        reason,
      })),
    },
    null,
    2,
  )
}

export function dnsHost(input: string) {
  const trimmed = input.trim()
  if (!trimmed || trimmed.length > 253 || /[\s/@\\:?#]/.test(trimmed))
    return null
  const host = trimmed.toLowerCase()
  const parts = host.split('.')
  if (parts.length < 2 || !/[a-z]/.test(parts[parts.length - 1])) return null
  return parts.every((s) => /^[a-z\d]([a-z\d-]{0,61}[a-z\d])?$/.test(s))
    ? host
    : null
}
