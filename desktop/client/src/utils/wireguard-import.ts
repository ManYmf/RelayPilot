import { ipv4, ipv6 } from 'cidr-block'
import isIP from 'validator/es/lib/isIP'

import { isValidIpCidr, normalizeHost } from './network'

const fields = {
  Interface: ['Address', 'PrivateKey', 'MTU', 'DNS'],
  Peer: [
    'PublicKey',
    'PresharedKey',
    'Endpoint',
    'AllowedIPs',
    'PersistentKeepalive',
  ],
}
const listFields = new Set(['Address', 'DNS', 'AllowedIPs'])
const unsupported: Record<string, string> = {
  preup: '不执行隧道启动脚本',
  postup: '不执行隧道启动脚本',
  predown: '不执行隧道停止脚本',
  postdown: '不执行隧道停止脚本',
  listenport: '出站节点无法保留固定的本地监听端口',
  table: '出站节点无法设置系统路由表',
  fwmark: '出站节点无法保留系统数据包标记',
  saveconfig: '出站节点无法在关闭时回写原配置',
}

type Section = {
  kind: keyof typeof fields
  line: number
  values: Map<string, string>
}

function readSections(text: string): Section[] {
  const sections: Section[] = []
  let current: Section | undefined
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = index + 1
    const entry = raw.split('#', 1)[0].trim()
    if (!entry) continue
    if (entry.startsWith('[')) {
      const kind = (['Interface', 'Peer'] as const).find(
        (key) => entry.toLowerCase() === `[${key.toLowerCase()}]`,
      )
      if (!kind) throw new Error(`第 ${line} 行：无法识别 WireGuard 配置段。`)
      if (
        (!current && kind !== 'Interface') ||
        (current && kind === 'Interface')
      ) {
        throw new Error(`第 ${line} 行：需要以唯一的 [Interface] 开头。`)
      }
      current = { kind, line, values: new Map() }
      sections.push(current)
      continue
    }
    const pair = /^([A-Za-z][A-Za-z0-9]{0,31})\s*=\s*(.*)$/.exec(entry)
    if (!current || !pair)
      throw new Error(`第 ${line} 行：需要配置段与字段赋值。`)
    const [, rawKey, value] = pair
    const lower = rawKey.toLowerCase()
    const key = fields[current.kind].find(
      (field) => field.toLowerCase() === lower,
    )
    if (!key) {
      const reason = Object.hasOwn(unsupported, lower)
        ? unsupported[lower]
        : `不支持 [${current.kind}] 中的这个字段`
      throw new Error(`第 ${line} 行 ${rawKey}：${reason}。`)
    }
    if (!value) throw new Error(`第 ${line} 行：${key} 不能为空。`)
    const existing = current.values.get(key)
    if (existing && !listFields.has(key))
      throw new Error(`第 ${line} 行：${key} 重复。`)
    current.values.set(key, existing ? `${existing},${value}` : value)
  }
  if (sections.length < 2)
    throw new Error('需要一个 [Interface] 和至少一个可拨出的 [Peer]。')
  return sections
}

function required(section: Section, field: string): string {
  const value = section.values.get(field)
  if (!value)
    throw new Error(`第 ${section.line} 行的 [${section.kind}] 缺少 ${field}。`)
  return value
}

function parseKey(section: Section, field: string): string {
  const value = required(section, field)
  if (
    !/^[A-Za-z0-9+/]{43}=$/.test(value) ||
    btoa(atob(value)) !== value ||
    (field !== 'PresharedKey' && /^A{43}=$/.test(value))
  ) {
    throw new Error(
      `第 ${section.line} 行的 [${section.kind}]：${field} 需要有效的 32 字节 Base64 密钥。`,
    )
  }
  return value
}

function parseEndpoint(section: Section) {
  const value = required(section, 'Endpoint')
  const parts = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d+)$/.exec(value)
  const host = parts && normalizeHost(parts[1] ?? parts[2])
  const port = Number(parts?.[3])
  if (
    !host ||
    (parts?.[1] && !isIP(host, 6)) ||
    host.includes('%') ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error(
      `第 ${section.line} 行的 [Peer]：Endpoint 需要 主机:端口 或 [IPv6]:端口。`,
    )
  }
  return { server: host, port }
}

function values(section: Section, field: string): string[] {
  return required(section, field)
    .split(',')
    .map((item) => item.trim())
}

function parsePrefix(value: string, section: Section, field: string) {
  const address = value.split('/')[0]
  const v6 = isIP(address, 6)
  const prefix = value.includes('/') ? value : `${value}/${v6 ? 128 : 32}`
  if (address.includes('%') || !isValidIpCidr(prefix)) {
    throw new Error(
      `第 ${section.line} 行的 [${section.kind}]：${field} 含无效的地址或前缀。`,
    )
  }
  return { prefix, v6 }
}

function numberField(
  section: Section,
  field: string,
  min: number,
  max: number,
) {
  const raw = required(section, field)
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value < min || value > max) {
    throw new Error(
      `第 ${section.line} 行的 [${section.kind}]：${field} 需要 ${min} 至 ${max} 的整数。`,
    )
  }
  return value
}

export function parseWireGuardProfile(
  text: string,
  name: string,
): Record<string, unknown> {
  const [config, ...peerSections] = readSections(text)
  const addresses: { ip?: string; ipv6?: string } = {}
  for (const value of values(config, 'Address')) {
    const { prefix, v6 } = parsePrefix(value, config, 'Address')
    const key = v6 ? 'ipv6' : 'ip'
    if (addresses[key])
      throw new Error(
        'Address：每个出站节点最多使用一个 IPv4 地址和一个 IPv6 地址。',
      )
    addresses[key] = prefix
  }
  const routes = new Set<string>()
  const publicKeys = new Set<string>()
  const keepalives = new Set<number>()
  const peers = peerSections.map((section) => {
    const publicKey = parseKey(section, 'PublicKey')
    if (publicKeys.has(publicKey))
      throw new Error(`第 ${section.line} 行：多个 [Peer] 使用同一 PublicKey。`)
    publicKeys.add(publicKey)
    const rawKeepalive = section.values.get('PersistentKeepalive')
    keepalives.add(
      !rawKeepalive || rawKeepalive.toLowerCase() === 'off'
        ? 0
        : numberField(section, 'PersistentKeepalive', 0, 65535),
    )
    const allowed = new Set<string>()
    for (const value of values(section, 'AllowedIPs')) {
      const { prefix, v6 } = parsePrefix(value, section, 'AllowedIPs')
      if (!addresses[v6 ? 'ipv6' : 'ip']) {
        throw new Error(
          `第 ${section.line} 行的 [Peer]：AllowedIPs 对应的地址族缺少本地 Address。`,
        )
      }
      const network = (v6 ? ipv6.cidr(prefix) : ipv4.cidr(prefix))
        .networkCIDR()
        .toString()
      if (allowed.has(network)) continue
      if (routes.has(network))
        throw new Error(
          `第 ${section.line} 行：多个 [Peer] 声明完全相同的 AllowedIPs 前缀。`,
        )
      allowed.add(network)
      routes.add(network)
    }
    return {
      ...parseEndpoint(section),
      'public-key': publicKey,
      ...(section.values.has('PresharedKey') && {
        'pre-shared-key': parseKey(section, 'PresharedKey'),
      }),
      'allowed-ips': [...allowed],
    }
  })
  if (keepalives.size !== 1)
    throw new Error(
      'PersistentKeepalive：Mihomo 在节点级设置此值，各 [Peer] 必须一致。',
    )

  const dns = config.values.has('DNS') ? values(config, 'DNS') : []
  for (const server of dns) {
    if (!isIP(server) || server.includes('%')) {
      throw new Error(
        'DNS：仅支持 IP 地址，无法将搜索域或系统 DNS 后缀转换为节点解析器。',
      )
    }
    const reachable = [...routes].some((cidr) =>
      cidr.includes(':')
        ? isIP(server, 6) && ipv6.cidr(cidr).includes(ipv6.address(server))
        : isIP(server, 4) && ipv4.cidr(cidr).includes(ipv4.address(server)),
    )
    if (!reachable)
      throw new Error('DNS：节点解析器必须在某个 [Peer] 的 AllowedIPs 范围内。')
  }
  const node = `WG · ${name.trim() || 'Tunnel'}`
  const selector = 'WireGuard'
  return {
    mode: 'rule',
    ...(addresses.ipv6 && { ipv6: true }),
    proxies: [
      {
        name: node,
        type: 'wireguard',
        udp: true,
        ...addresses,
        'private-key': parseKey(config, 'PrivateKey'),
        // The short peer syntax in the bundled core replaces explicit ranges with /0.
        peers,
        'persistent-keepalive': [...keepalives][0],
        ...(config.values.has('MTU') && {
          mtu: numberField(config, 'MTU', 68, 65535),
        }),
        ...(dns.length > 0 && { 'remote-dns-resolve': true, dns }),
      },
    ],
    'proxy-groups': [{ name: selector, type: 'select', proxies: [node] }],
    rules: [
      ...[...routes].map(
        (cidr) =>
          `${cidr.includes(':') ? 'IP-CIDR6' : 'IP-CIDR'},${cidr},${selector}`,
      ),
      'MATCH,DIRECT',
    ],
  }
}
