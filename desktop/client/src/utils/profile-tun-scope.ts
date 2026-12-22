import { ipv4, ipv6 } from 'cidr-block'

import type { ProfileTunScope } from '@/services/bindings'

import { isValidIpCidr } from './network'

export const dnsRoutes = ['198.19.255.254/32', 'fdfe:dcba:9876::2/128']

export function dnsOnlyCapture(tun?: {
  enable: boolean
  device: string
  autoRoute: boolean
  routeAddress?: string[]
  routeAddressSet?: string[]
  inet4RouteAddress?: string[]
  inet6RouteAddress?: string[]
}) {
  if (
    !tun?.enable ||
    !tun.autoRoute ||
    tun.device !== 'RelayPilotDNS' ||
    tun.routeAddressSet?.length
  )
    return false
  const routes = [
    ...(tun.routeAddress ?? []),
    ...(tun.inet4RouteAddress ?? []),
    ...(tun.inet6RouteAddress ?? []),
  ]
  return (
    routes.length === dnsRoutes.length &&
    dnsRoutes.every((route) => routes.includes(route))
  )
}

export function profileTunScope(
  verge: IVergeConfig | null | undefined,
  uid: string | null | undefined,
): ProfileTunScope {
  return (uid && verge?.relay_tun_scopes?.[uid]) || { mode: 'inherit' }
}

export function effectiveTunScope(
  verge: IVergeConfig | null | undefined,
  uid: string | null | undefined,
): ProfileTunScope {
  return verge?.enable_tun_mode ? profileTunScope(verge, uid) : { mode: 'off' }
}

export function tunScopeLabel(
  mode: ProfileTunScope['mode'],
  copy: (zh: string, en: string) => string,
) {
  return {
    inherit: copy('沿用订阅和脚本', 'Use profile and scripts'),
    off: copy('关闭', 'Off'),
    dns: copy('仅 DNS', 'DNS only'),
    custom: copy('DNS 和自定义地址段', 'DNS and custom networks'),
    global: copy('全局接管', 'All traffic'),
  }[mode]
}

export function splitTunRoutes(value: string) {
  return value.split(/[\s,;，；]+/).filter(Boolean)
}

export function invalidTunRoute(routes: string[]) {
  const seen = new Set(dnsRoutes)
  return routes.find((route) => {
    if (!isValidIpCidr(route) || !/\/[1-9]\d{0,2}$/.test(route)) return true
    const cidr = route.includes(':') ? ipv6.cidr(route) : ipv4.cidr(route)
    const net = cidr.networkCIDR().toString()
    if (net !== cidr.toString() || seen.has(net)) return true
    seen.add(net)
    return false
  })
}

export function sameTunScope(left: ProfileTunScope, right: ProfileTunScope) {
  if (left.mode !== right.mode) return false
  return (
    left.mode !== 'custom' ||
    (right.mode === 'custom' &&
      left.routes.join('\n') === right.routes.join('\n'))
  )
}

export function mayExpandTun(before: ProfileTunScope, next: ProfileTunScope) {
  if (
    sameTunScope(before, next) ||
    next.mode === 'off' ||
    before.mode === 'global'
  )
    return false
  if (before.mode === 'off' || before.mode === 'inherit') return true
  if (next.mode === 'dns') return false
  if (next.mode === 'custom' && before.mode === 'custom')
    return next.routes.some((cidr) => !before.routes.includes(cidr))
  return true
}
