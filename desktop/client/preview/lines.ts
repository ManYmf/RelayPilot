import type {
  LineStrategy,
  PrfItem_Serialize,
  ProxyGroupView_Serialize,
  ProxyNodeView_Serialize,
  ProxyViewV1_Serialize,
  RelayGroupPolicy,
  RelayGroupStatus,
  RelayMonitorStatus,
  SwitchRecord,
} from '../src/services/bindings'

const start = Date.now()
const uid = 'preview'
const primary = '智能优选'
const research = '学术访问'
const video = '影音娱乐'
const capabilities = {
  udp: true,
  xudp: false,
  tfo: true,
  mptcp: false,
  smux: false,
}
const nodes = [
  ['DIRECT', 'Direct', 9],
  ['REJECT', 'Reject', 0],
  ['香港 01', 'Trojan', 32],
  ['香港 02', 'Vless', 46],
  ['新加坡 01', 'Shadowsocks', 63],
  ['新加坡 02', 'Trojan', 71],
  ['东京 01', 'Vless', 54],
  ['首尔 01', 'Hysteria2', 68],
  ['洛杉矶 01', 'Trojan', 149],
  ['法兰克福 01', 'Vless', 197],
] as const
const names: string[] = nodes.slice(2).map(([name]) => name)
const members = new Map<string, string[]>([
  [primary, names],
  [research, ['新加坡 01', '东京 01', '香港 02', '洛杉矶 01', '法兰克福 01']],
  [video, ['香港 02', '新加坡 02', '东京 01', '首尔 01', 'DIRECT']],
  ['GLOBAL', [primary, research, video, 'DIRECT', ...names]],
])
const selected = new Map([...members].map(([group, list]) => [group, list[0]]))
const policies = new Map<string, RelayGroupPolicy>([
  [research, { strategy: 'stable', holdSeconds: 180, locked: false }],
])
const holdUntil = new Map<string, number>()
let strategy: LineStrategy = 'balanced'
const profile: PrfItem_Serialize = {
  uid,
  name: '我的订阅',
  type: 'remote',
  file: 'preview.yaml',
  smart_group: primary,
  updated: Math.floor(start / 1000) - 1200,
  extra: {
    upload: 2 * 2 ** 30,
    download: 36 * 2 ** 30,
    total: 200 * 2 ** 30,
    expire: Math.floor(start / 1000) + 28 * 86400,
  },
  option: {
    merge: null,
    script: null,
    proxies: null,
    groups: null,
    rules: null,
    allow_auto_update: false,
  },
}

export function setStrategy(value: string) {
  strategy = value as LineStrategy
}

const measured = new Map<string, number>(
  nodes.map(([name, , delay]) => [name, delay]),
)
const timestamps = new Map<string, number>()
function resolveNode(name: string) {
  const current = selected.get(name) ?? name
  return selected.get(current) ?? current
}

function delay(name: string, measure = false) {
  const key = resolveNode(name)
  const previous = measured.get(key) ?? 0
  if (!measure || !previous) return previous
  const base = nodes.find(([n]) => n === key)?.[2] ?? previous
  const next = previous >= base + 3 ? base - 2 : previous + 1
  measured.set(key, next)
  timestamps.set(key, Date.now())
  return next
}

function history(name: string) {
  const ms = delay(name)
  const at = timestamps.get(resolveNode(name)) ?? start
  return ms
    ? [3, -2, 1, 0].map((offset, i) => ({
        time: new Date(at - (3 - i) * 4000).toISOString(),
        delay: ms + offset,
      }))
    : []
}

function view(): ProxyViewV1_Serialize {
  const records: Record<string, ProxyNodeView_Serialize> = {}
  const ids = new Map<string, string>()
  nodes.forEach(([name, type], i) => {
    const recordId = `c:${i}`
    ids.set(name, recordId)
    records[recordId] = {
      ...capabilities,
      name,
      type,
      recordId,
      history: history(name),
      source: { kind: 'core', proxyName: name },
    }
  })
  const group = (name: string): ProxyGroupView_Serialize => ({
    ...capabilities,
    name,
    type: 'Selector',
    now: selected.get(name),
    history: history(name),
    members: (members.get(name) ?? []).map((member) => {
      const recordId = ids.get(member)
      return recordId
        ? { kind: 'node', name: member, recordId }
        : { kind: 'group', name: member }
    }),
  })
  return {
    schemaVersion: 1,
    orderSource: 'runtime',
    providerState: 'ready',
    global: group('GLOBAL'),
    direct: ids.get('DIRECT') ?? null,
    groups: [primary, research, video].map(group),
    records,
    standalone: [...ids.values()],
    providers: [],
  }
}

function proxy(name: string) {
  const all = members.get(name)
  const type = all ? 'Selector' : nodes.find(([n]) => n === name)?.[1]
  if (!type) throw new Error('示例节点不存在')
  return {
    ...capabilities,
    name,
    type,
    alive: true,
    history: history(name),
    extra: {},
    uot: false,
    interface: '',
    dialerProxy: '',
    routingMark: 0,
    providerName: '',
    ...(all && { now: selected.get(name), all: [...all] }),
  }
}

function resetHold(group: string) {
  holdUntil.set(
    group,
    Date.now() + (policies.get(group)?.holdSeconds ?? 0) * 1000,
  )
}

function select(group: string, node: string) {
  if (!members.get(group)?.includes(node))
    throw new Error('此节点不属于所选策略组')
  if (selected.get(group) !== node) {
    selected.set(group, node)
    resetHold(group)
  }
  return null
}

function status(group: string): RelayGroupStatus {
  const now = selected.get(group)
  const node = now && names.includes(now) ? now : null
  const policy = policies.get(group) ?? null
  const preference = policy?.strategy ?? strategy
  const ms = node ? delay(node) : 0
  const jitterMs = 4
  const cost =
    typeof preference === 'object'
      ? Math.floor(
          (ms * preference.custom.latency +
            jitterMs * preference.custom.jitter) /
            4,
        )
      : ms +
        ({ balanced: 2, stable: 4, jitter: 8, economy: 2, latency: 1 }[
          preference
        ] ?? 2)
  const automatic = node && !policy?.locked
  return {
    group,
    policy,
    node,
    stage: node ? 'monitoring' : 'waiting',
    quality: node
      ? { medianMs: ms, jitterMs, cost, failureRate: 0, samples: 75 }
      : null,
    surveySeconds: automatic ? (preference === 'economy' ? 120 : 60) : null,
    holdRemaining: automatic
      ? Math.max(
          0,
          Math.ceil(((holdUntil.get(group) ?? 0) - Date.now()) / 1000),
        )
      : 0,
  }
}

function monitor(): RelayMonitorStatus {
  const group = profile.smart_group ?? null
  const groups = [
    ...new Set([...(group ? [group] : []), ...policies.keys()]),
  ].map(status)
  const current = group ? groups[0] : undefined
  return structuredClone({
    profileUid: uid,
    group,
    groups,
    strategy,
    quality: current?.quality ?? null,
    stage: current?.stage ?? 'idle',
    surveySeconds: current?.surveySeconds ?? null,
    node: current?.node ?? null,
  })
}

function event(
  minutes: number,
  group: string,
  from: string,
  to: string,
  previous: number | null,
): SwitchRecord {
  return {
    id: `example-${minutes}`,
    timestampMs: start - minutes * 60000,
    event: {
      profile: uid,
      profileName: profile.name,
      group,
      from,
      to,
      reason: previous === null ? 'failover' : 'improvement',
      previous: {
        initialMs: previous,
        confirmMs: previous === null ? null : previous + 4,
        failureRate: previous === null ? 0.25 : 0,
      },
      selected: {
        initialMs: delay(to) + 1,
        confirmMs: delay(to),
        failureRate: 0,
      },
    },
  }
}

// The desktop history contains automatic decisions only. Manual selections do not create probe evidence.
const switches = [
  event(12, primary, '东京 01', '香港 01', 78),
  event(48, research, '洛杉矶 01', '新加坡 01', 161),
  event(132, primary, '香港 02', '东京 01', null),
]

export function lineCommand(cmd: string, args: Record<string, any>): unknown {
  switch (cmd) {
    case 'get_profiles':
      return structuredClone({
        current: uid,
        items: [
          {
            ...profile,
            relay_groups: Object.fromEntries(policies),
            selected: [...selected].map(([name, now]) => ({ name, now })),
          },
        ],
      })
    case 'get_proxy_view':
      return view()
    case 'get_next_update_time':
      return null
    case 'read_profile_file':
      if (args.index !== uid) return ''
      return [
        '# 我的订阅 · 预览数据，仅展示节点和策略组',
        'proxies:',
        ...nodes
          .slice(2)
          .map(
            ([name, type]) =>
              `  - { name: "${name}", type: ${type.toLowerCase()} }`,
          ),
        'proxy-groups:',
        ...[primary, research, video].map(
          (name) =>
            `  - name: "${name}"\n    type: select\n    proxies: ${JSON.stringify(members.get(name))}`,
        ),
      ].join('\n')
    case 'get_relay_monitor_status':
      return monitor()
    case 'get_relay_switch_history':
      return {
        records: structuredClone(switches.slice(0, args.limit ?? 100)),
        total: switches.length,
        storageOk: true,
      }
    case 'set_relay_group_policy':
    case 'select_relay_group_node':
      if (
        args.profileUid !== uid ||
        (cmd === 'set_relay_group_policy' && args.group === 'GLOBAL') ||
        !members.has(args.group)
      )
        throw new Error('示例订阅或策略组不可用')
      if (cmd === 'select_relay_group_node')
        return select(args.group, args.node)
      if (args.policy) policies.set(args.group, structuredClone(args.policy))
      else policies.delete(args.group)
      resetHold(args.group)
      return null
    case 'patch_profile': {
      if (args.index !== uid) throw new Error('示例订阅不可用')
      const patch = args.profile
      if (
        patch.smart_group != null &&
        profile.smart_group !== patch.smart_group
      ) {
        if (profile.smart_group) policies.delete(profile.smart_group)
        profile.smart_group = patch.smart_group || null
      }
      for (const row of patch.selected ?? []) select(row.name, row.now)
      profile.name = patch.name ?? profile.name
      profile.desc = patch.desc ?? profile.desc
      if (patch.option) profile.option = { ...profile.option, ...patch.option }
      return null
    }
    case 'patch_profiles_config':
    case 'enhance_profiles':
      return { status: 'valid' }
    case 'update_profile':
      profile.updated = Math.floor(Date.now() / 1000)
      return null
    case 'plugin:mihomo|select_node_for_group':
    case 'record_selected_node':
      return select(args.groupName, args.node)
    case 'plugin:mihomo|unfixed_proxy':
    case 'forget_selected_node':
    case 'sync_tray_proxy_selection':
    case 'sync_runtime_providers':
      return null
    case 'plugin:mihomo|get_groups':
      return { proxies: [...members.keys()].map(proxy) }
    case 'plugin:mihomo|get_group_by_name':
      return proxy(args.groupName)
    case 'plugin:mihomo|get_proxy_by_name':
      return proxy(args.proxiesName ?? args.proxyName)
    case 'plugin:mihomo|get_proxies': {
      const all = [...members.keys(), ...measured.keys()]
      return {
        proxies: Object.fromEntries(all.map((name) => [name, proxy(name)])),
      }
    }
    case 'plugin:mihomo|get_proxy_providers':
      return { providers: {} }
    case 'plugin:mihomo|delay_group':
      return Object.fromEntries(
        (members.get(args.groupName) ?? []).map((n) => [n, delay(n, true)]),
      )
    case 'plugin:mihomo|healthcheck_node_in_provider':
    case 'plugin:mihomo|delay_proxy_by_name':
      return { delay: delay(args.proxyName, true) }
    case 'test_delay':
      return delay(primary, true)
    default:
      return undefined
  }
}
