import { describe, expect, test } from 'vitest'

import { parseWireGuardProfile } from './wireguard-import'

const key = (n: number) => btoa(String.fromCharCode(n).repeat(32))
const config = `[Interface]
Address = 10.77.0.2/24, fd77::2/64
PrivateKey = ${key(1)}
MTU = 1370
DNS = 10.77.0.1
[Peer]
PublicKey = ${key(2)}
PresharedKey = ${key(3)}
Endpoint = [2001:db8::44]:51820
AllowedIPs = 10.77.0.0/24
PersistentKeepalive = 25
`

describe('WireGuard profile import', () => {
  test('preserves peer boundaries and separates endpoint, tunnel DNS and routing', () => {
    const result = parseWireGuardProfile(
      config +
        `[Peer]
PublicKey = ${key(4)}
Endpoint = vpn.example.test:53
AllowedIPs = fd77::/64
PersistentKeepalive = 25
`,
      'Office',
    )
    expect(result).toMatchObject({
      mode: 'rule',
      proxies: [
        {
          type: 'wireguard',
          ip: '10.77.0.2/24',
          ipv6: 'fd77::2/64',
          'private-key': key(1),
          mtu: 1370,
          'persistent-keepalive': 25,
          'remote-dns-resolve': true,
          dns: ['10.77.0.1'],
          udp: true,
          peers: [
            {
              server: '2001:db8::44',
              port: 51820,
              'public-key': key(2),
              'pre-shared-key': key(3),
              'allowed-ips': ['10.77.0.0/24'],
            },
            {
              server: 'vpn.example.test',
              port: 53,
              'public-key': key(4),
              'allowed-ips': ['fd77::/64'],
            },
          ],
        },
      ],
      'proxy-groups': [
        { name: 'WireGuard', type: 'select', proxies: ['WG · Office'] },
      ],
      rules: [
        'IP-CIDR,10.77.0.0/24,WireGuard',
        'IP-CIDR6,fd77::/64,WireGuard',
        'MATCH,DIRECT',
      ],
    })
    expect(result).not.toHaveProperty('dns')
  })

  test('keeps a narrow single-peer route in explicit peers, even for one host', () => {
    const result = parseWireGuardProfile(
      config.replaceAll('10.77.0.0/24', '10.77.0.1/32'),
      'DIRECT',
    )
    expect(result.proxies).toMatchObject([
      { peers: [{ 'allowed-ips': ['10.77.0.1/32'] }] },
    ])
    expect(result.rules).toEqual([
      'IP-CIDR,10.77.0.1/32,WireGuard',
      'MATCH,DIRECT',
    ])
  })

  test.each([
    ['MTU = 1370', 'PostUp = confidential-program', /PostUp/],
    ['MTU = 1370', 'Table = off', /Table/],
    ['MTU = 1370', 'ListenPort = 9000', /ListenPort/],
    ['MTU = 1370', 'SaveConfig = true', /SaveConfig/],
    ['DNS = 10.77.0.1', 'DNS = 10.77.0.1, corp.example', /DNS.*搜索域/],
    ['DNS = 10.77.0.1', 'DNS = 192.0.2.1', /DNS.*AllowedIPs/],
    ['10.77.0.2/24, fd77::2/64', '10.77.0.2/24, 192.0.2.1', /Address/],
    ['[2001:db8::44]:51820', '2001:db8::44:51820', /Endpoint/],
    ['[2001:db8::44]:51820', 'test.example:65536', /Endpoint/],
    ['10.77.0.0/24', '10.77.0.0/33', /AllowedIPs/],
    [key(1), 'secret-that-must-stay-private', /PrivateKey/],
  ])('rejects lossy or malformed %s', (original, replacement, reason) => {
    const convert = () =>
      parseWireGuardProfile(config.replace(original, replacement), 'test')
    expect(convert).toThrow(reason)
    expect(convert).not.toThrow(
      /secret-that-must-stay-private|confidential-program/,
    )
  })

  test('rejects conflicting per-peer keepalives', () => {
    const second = `[Peer]
PublicKey = ${key(4)}
Endpoint = vpn.example:51820
AllowedIPs = fd77::/64
`
    expect(() => parseWireGuardProfile(config + second, 'test')).toThrow(
      /PersistentKeepalive/,
    )
  })
})
