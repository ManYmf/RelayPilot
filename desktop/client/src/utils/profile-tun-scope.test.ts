import { expect, it } from 'vitest'

import {
  dnsOnlyCapture,
  effectiveTunScope,
  invalidTunRoute,
  mayExpandTun,
  profileTunScope,
  splitTunRoutes,
} from './profile-tun-scope'

it('keeps profile choices independent of the master switch and other profiles', () => {
  const settings: IVergeConfig = {
    enable_tun_mode: false,
    relay_tun_scopes: { one: { mode: 'dns' }, two: { mode: 'off' } },
  }
  expect(profileTunScope(settings, 'one').mode).toBe('dns')
  expect(effectiveTunScope(settings, 'one').mode).toBe('off')
  settings.enable_tun_mode = true
  expect(effectiveTunScope(settings, 'one').mode).toBe('dns')
  expect(effectiveTunScope(settings, 'two').mode).toBe('off')
  expect(effectiveTunScope(settings, 'new').mode).toBe('inherit')
})

it('identifies inherited DNS capture only when no other networks are routed', () => {
  const tun = {
    enable: true,
    autoRoute: true,
    device: 'RelayPilotDNS',
    routeAddress: ['fdfe:dcba:9876::2/128', '198.19.255.254/32'],
  }
  expect(dnsOnlyCapture(tun)).toBe(true)
  expect(dnsOnlyCapture({ ...tun, enable: false })).toBe(false)
  expect(dnsOnlyCapture({ ...tun, routeAddressSet: ['other'] })).toBe(false)
  expect(dnsOnlyCapture({ ...tun, inet4RouteAddress: ['192.0.2.0/24'] })).toBe(
    false,
  )
})

it('rejects default routes, host bits and duplicate IPv6 spellings', () => {
  const routes = splitTunRoutes('192.0.2.0/24，2001:db8::/48\n203.0.113.4/32')
  expect(invalidTunRoute(routes)).toBeUndefined()
  for (const bad of [
    '0.0.0.0/0',
    '::/0',
    '192.0.2.8/24',
    '192.0.2.0/024',
    '2001:db8:0::/48',
    '198.19.255.254/32',
    'fdfe:dcba:9876::2/128',
    '2001:db8::1/129',
    '192.0.2.0',
  ]) {
    expect(invalidTunRoute([...routes, bad])).toBe(bad)
  }
})

it('warns before adding coverage or reverting to unknown scripted routes', () => {
  const dns = { mode: 'dns' } as const
  const custom = { mode: 'custom' as const, routes: ['192.0.2.0/24'] }
  expect(mayExpandTun(dns, custom)).toBe(true)
  expect(mayExpandTun(custom, dns)).toBe(false)
  expect(mayExpandTun(dns, { mode: 'inherit' })).toBe(true)
  expect(mayExpandTun({ mode: 'inherit' }, { mode: 'global' })).toBe(true)
  expect(mayExpandTun(custom, { ...custom, routes: ['198.51.100.0/24'] })).toBe(
    true,
  )
  expect(mayExpandTun(custom, { mode: 'off' })).toBe(false)
})
