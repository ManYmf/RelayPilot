import { ipv4, ipv6 } from 'cidr-block'
import type { Connections, Rules, RuleProviders } from 'tauri-plugin-mihomo-api'

import type {
  DnsCheck,
  MatchKind,
  PathPreview,
  RoutePreview,
  RouteProbe,
  SiteUsagePage,
  VisualRoute,
} from '../src/services/bindings'
import { dnsHost } from '../src/utils/network-report'
import { sameRules } from '../src/utils/visual-routes'

const smart = '智能优选'
const academic = '学术访问'
const nodes = new Map([
  [smart, '香港 01'],
  [academic, '新加坡 01'],
])
const started = Date.now()
const provider = '学术期刊'
const journals = [
  'science.org',
  'sciencedirect.com',
  'springer.com',
  'wiley.com',
]
let updatedAt = started - 2_400_000
let saved: VisualRoute[] = [
  { kind: 'suffix', value: 'nju.edu.cn', target: 'DIRECT', enabled: true },
  { kind: 'suffix', value: 'nature.com', target: academic, enabled: true },
  { kind: 'domain', value: 'github.com', target: smart, enabled: true },
  { kind: 'process', value: 'Zotero.exe', target: academic, enabled: true },
]

export function visualRules(): VisualRoute[] {
  return saved.map((rule) => ({ ...rule }))
}

function network(value: string) {
  if (!/\/[1-9]\d{0,2}$/.test(value)) return null
  const ip = value.includes(':') ? ipv6 : ipv4
  if (!ip.isValidCIDR(value)) return null
  const block = ip.cidr(value)
  return block.toString() === block.networkCIDR().toString()
    ? block.toString()
    : null
}

function valid(kind: MatchKind, value: string, probe = false) {
  if (!value || value.trim() !== value || /[(),\p{Cc}]/u.test(value))
    return false
  switch (kind) {
    case 'process':
      return /^[^\\/:*?"<>|]+\.exe$/i.test(value)
    case 'network':
      return probe
        ? ipv4.isValidAddress(value) || ipv6.isValidAddress(value)
        : !!network(value)
    case 'domain':
    case 'suffix':
      return !!dnsHost(value)
  }
}

function suffix(host: string, value: string) {
  return host === value || host.endsWith('.' + value)
}

function matches(kind: MatchKind, pattern: string, probe: RouteProbe) {
  const value = probe.value.toLowerCase()
  if (probe.kind === 'network') {
    if (kind !== 'network' || pattern.includes(':') !== value.includes(':'))
      return false
    return value.includes(':')
      ? ipv6.cidr(pattern).includes(ipv6.address(value))
      : ipv4.cidr(pattern).includes(ipv4.address(value))
  }
  if ((kind === 'process') !== (probe.kind === 'process')) return false
  return kind === 'suffix'
    ? suffix(value, pattern.toLowerCase())
    : kind !== 'network' && value === pattern.toLowerCase()
}

function preview(
  rules: VisualRoute[],
  probe?: RouteProbe | null,
): RoutePreview {
  if (rules.length > 128) return { issue: 'limit', index: 128 }
  const seen = new Set<string>()
  for (const [index, rule] of rules.entries()) {
    if (
      !valid(rule.kind, rule.value) ||
      !rule.target ||
      /[(),\p{Cc}]/u.test(rule.target)
    )
      return { issue: 'invalid', index }
    if (!rule.enabled) continue
    const key =
      rule.kind +
      ':' +
      (rule.kind === 'network' ? network(rule.value) : rule.value.toLowerCase())
    if (seen.has(key)) return { issue: 'duplicate', index }
    seen.add(key)
  }
  if (!probe) return { issue: null, index: null }
  if (!valid(probe.kind, probe.value, true))
    return { issue: 'probe', index: null }
  const index = rules.findIndex(
    (r) => r.enabled && matches(r.kind, r.value, probe),
  )
  return { issue: null, index: index < 0 ? null : index }
}

type RuleKind = MatchKind | 'set' | 'match'
type Entry = { kind: RuleKind; value: string; target: string }
const labels = {
  domain: ['Domain', 'DOMAIN'],
  suffix: ['DomainSuffix', 'DOMAIN-SUFFIX'],
  process: ['ProcessName', 'PROCESS-NAME'],
  network: ['IPCIDR', 'IP-CIDR'],
  set: ['RuleSet', 'RULE-SET'],
  match: ['Match', 'MATCH'],
} as const
const profileRules: Entry[] = [
  { kind: 'suffix', value: 'baidu.com', target: 'DIRECT' },
  { kind: 'suffix', value: 'edu.cn', target: 'DIRECT' },
  { kind: 'suffix', value: 'qq.com', target: 'DIRECT' },
  { kind: 'set', value: provider, target: academic },
  { kind: 'suffix', value: 'githubusercontent.com', target: smart },
  { kind: 'suffix', value: 'cn', target: 'DIRECT' },
  { kind: 'match', value: '', target: smart },
]

function runtime() {
  const custom = saved.filter((r) => r.enabled)
  return [...custom, ...profileRules].map((entry, index) => ({
    ...entry,
    index,
    custom: index < custom.length,
  }))
}

function resolve(host: string, process: string, ip = '') {
  let partial = false
  for (const rule of runtime()) {
    const { kind, value } = rule
    const query = kind === 'process' ? process : kind === 'network' ? ip : host
    if (kind === 'match') return { rule, partial }
    if (!query) {
      partial = true
      continue
    }
    if (
      kind === 'set'
        ? journals.some((domain) => suffix(host, domain))
        : matches(kind, value, { kind, value: query })
    )
      return { rule, partial }
  }
  throw new Error('Missing fallback rule')
}

function path(query: string, process: boolean, mode: string): PathPreview {
  if (mode === 'direct' || mode === 'global')
    return {
      source: 'mode',
      position: null,
      kind: mode,
      target: mode.toUpperCase(),
      partial: false,
    }
  const { rule, partial } = resolve(
    process ? '' : query.toLowerCase(),
    process ? query : '',
  )
  return {
    source: rule.custom ? 'custom' : 'profile',
    position: rule.index + 1,
    kind: labels[rule.kind][1],
    target: rule.target,
    partial,
  }
}

const samples = [
  ['www.nju.edu.cn', 'msedge.exe', 31, 100, 2],
  ['www.baidu.com', 'chrome.exe', 7, 45, 1],
  ['www.nature.com', 'chrome.exe', 92, 370, 8],
  ['github.com', 'Code.exe', 68, 1100, 10],
  ['raw.githubusercontent.com', 'Code.exe', 16, 124, 4],
  ['www.science.org', 'Zotero.exe', 47, 295, 5],
  ['www.sciencedirect.com', 'Zotero.exe', 26, 170, 3],
  ['mail.qq.com', 'Weixin.exe', 6, 250, 2],
  ['library.nju.edu.cn', 'msedge.exe', 58, 380, 4],
] as const
const closed = new Set<string>()

export function sampleConnections(): Connections {
  const seconds = Math.floor((Date.now() - started) / 1000)
  const connections = samples.map(([host, process, mb, kb, rate], i) => {
    const destinationIP = '192.0.2.' + (i + 10)
    const { rule } = resolve(host, process, destinationIP)
    const node = nodes.get(rule.target)
    return {
      id: 'preview-' + i,
      metadata: {
        network: 'TCP' as const,
        type: 'HTTPS' as const,
        host,
        process,
        processPath: 'C:\\Apps\\' + process,
        sourceIP: '127.0.0.1',
        sourcePort: String(52110 + i),
        destinationIP,
        destinationPort: '443',
        sourceGeoIP: null,
        destinationGeoIP: null,
        sourceIPASN: '',
        destinationIPASN: '',
        inboundIP: '127.0.0.1',
        inboundPort: '7897',
        inboundName: '',
        inboundUser: '',
        dnsMode: 'Normal' as const,
        uid: 0,
        dscp: 0,
        sniffHost: host,
        specialProxy: '',
        specialRules: '',
        remoteDestination: '',
      },
      upload: kb * 1024 + seconds * rate * 123,
      download: mb * 1024 * 1024 + seconds * rate * 3089,
      start: new Date(started - (50 + i * 37) * 1000).toISOString(),
      chains: node ? [node, rule.target] : [rule.target],
      providerChains: null,
      rule: labels[rule.kind][0],
      rulePayload: rule.value,
    }
  })
  return {
    uploadTotal: connections.reduce((sum, row) => sum + row.upload, 0),
    downloadTotal: connections.reduce((sum, row) => sum + row.download, 0),
    connections: connections.filter(
      (row) => !closed.has(row.id) && row.chains[0] !== 'REJECT',
    ),
    memory: 85 * 1024 * 1024,
  }
}

function usage(period: string, offset: number): SiteUsagePage {
  const factor = period === 'lifetime' ? 7 : 1
  const rows = samples
    .map(([site, , mb, kb], i) => {
      const direct =
        site.endsWith('.cn') ||
        site.endsWith('baidu.com') ||
        site.endsWith('qq.com')
      const down = mb * 35 * 1024 * 1024
      const up = kb * 35 * 1024
      return {
        site,
        count: (mb + 13) * factor,
        last_seen: Math.floor(started / 1000) - i * 30,
        direct_up: direct ? up * factor : 0,
        direct_down: direct ? down * factor : 0,
        proxy_up: direct ? 0 : up * factor,
        proxy_down: direct ? 0 : down * factor,
      }
    })
    .sort((a, b) => b.count - a.count)
  const up =
    rows.reduce((sum, row) => sum + row.direct_up + row.proxy_up, 0) / factor
  const down =
    rows.reduce((sum, row) => sum + row.direct_down + row.proxy_down, 0) /
    factor
  return {
    month: new Date(started).toISOString().slice(0, 7),
    month_upload: up,
    month_download: down,
    lifetime_upload: up * 7,
    lifetime_download: down * 7,
    meter: 'ok',
    total: rows.length,
    rows: rows.slice(offset, offset + 50),
  }
}

export function routeCommand(cmd: string, args: Record<string, any>): unknown {
  switch (cmd.replace(/^plugin:mihomo\|/, '')) {
    case 'preview_visual_routes':
      return preview(args.rules, args.probe)
    case 'save_visual_routes':
      if (
        args.profile !== 'preview' ||
        !sameRules(saved, args.expected) ||
        preview(args.rules).issue
      )
        throw new Error('请检查当前订阅和规则后重试。')
      saved = args.rules.map((r: VisualRoute) => ({ ...r }))
      return null
    case 'preview_network_path':
      if (args.profile !== 'preview') throw new Error('订阅已切换。')
      return path(args.query, args.process, args.mode)
    case 'get_rules':
      return {
        rules: runtime().map(({ kind, value, target, index }) => ({
          index,
          type: labels[kind][0],
          payload: value,
          proxy: target,
          size: kind === 'set' ? journals.length : 1,
        })),
      } satisfies Rules
    case 'get_rule_providers':
      return {
        providers: {
          [provider]: {
            name: provider,
            type: 'Rule',
            format: 'Yaml',
            behavior: 'Domain',
            vehicleType: 'Inline',
            ruleCount: journals.length,
            updatedAt: new Date(updatedAt).toISOString(),
          },
        },
      } satisfies RuleProviders
    case 'update_rule_provider':
      updatedAt = Date.now()
      return null
    case 'sync_runtime_providers':
    case 'flush_dns':
    case 'flush_fake_ip':
      return null
    case 'diagnose_dns': {
      const host = dnsHost(args.host)
      const found = !!host && !host.endsWith('.invalid')
      return {
        ipv4: found,
        ipv6: found && host !== 'github.com',
        elapsedMs: found ? 12 : 43,
      } satisfies DnsCheck
    }
    case 'get_connections':
      return sampleConnections()
    case 'list_tun_bypass_apps':
      return [...new Set(samples.map(([, name]) => name))].map((name) => ({
        name,
        path: 'C:\\Apps\\' + name,
      }))
    case 'close_connection':
      closed.add(args.connectionId)
      return null
    case 'close_all_connections':
      samples.forEach((_, i) => closed.add('preview-' + i))
      return null
    case 'get_relay_site_usage':
      return usage(args.period, args.offset ?? 0)
    default:
      return undefined
  }
}
