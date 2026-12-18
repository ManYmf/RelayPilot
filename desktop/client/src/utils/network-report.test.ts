import { describe, expect, it } from 'vitest'

import type {
  ComponentState,
  DnsCheck,
  ExternalComponent,
  ExternalComponentId,
  MeshSnapshot,
  NetworkControls,
  PrfItem_Serialize,
  VisualRoute,
} from '@/services/bindings'

import { dnsHost, exportSummary, networkReport } from './network-report'
import type { Check, CheckRow, Report } from './network-report'

type Scenario = Parameters<typeof networkReport>[0]

const NOW = 1_700_000_000_000
const ids: ExternalComponentId[] = [
  'tailscale',
  'campus',
  'sshClient',
  'sshServer',
  'code',
  'extension',
]
const profile = (over: Partial<PrfItem_Serialize> = {}): PrfItem_Serialize => ({
  uid: 'uid-1',
  type: 'remote',
  name: 'secret profile',
  file: null,
  updated: null,
  ...over,
})
const controls = (over: Partial<NetworkControls> = {}): NetworkControls => ({
  profile: 'uid-1',
  smartGroup: false,
  proxy: true,
  owner: 'merged',
  tun: false,
  coreReady: true,
  tunReady: true,
  mode: 'rule',
  strategy: 'balanced',
  campusAuto: false,
  campusInstalled: false,
  meshScope: null,
  mesh: null,
  ...over,
})
const components = (
  states: ComponentState[] = ids.map(() => 'installed'),
): ExternalComponent[] =>
  ids.map((id, i) => ({
    id,
    state: states[i] ?? 'unknown',
    version: null,
    running: null,
    standalone: false,
  }))
const mesh = (over: Partial<MeshSnapshot> = {}): MeshSnapshot => ({
  identity: 'id',
  state: 'running',
  local: null,
  peers: [],
  exitNode: false,
  enabled: true,
  peerId: null,
  username: 'secret-user',
  tun: false,
  campus: 'unknown',
  sshServer: 'unknown',
  pairedSsh: false,
  recovery: 'off',
  unattended: false,
  localUser: 'secret-user',
  managed: true,
  needsIsolation: false,
  diagnostics: [],
  route: 'ok',
  ip: null,
  exclusions: [],
  updatedAt: null,
  ...over,
})
const scenario = (over: Partial<Scenario> = {}): Scenario => ({
  online: true,
  controls: controls(),
  profiles: { current: 'uid-1', items: [profile()] },
  mesh: null,
  campus: null,
  components: components(),
  routes: [],
  groups: [],
  ...over,
})
const row = (report: Report, check: Check): CheckRow => {
  const found = report.rows.find((entry) => entry.check === check)
  if (!found) throw new Error(`missing row: ${check}`)
  return found
}

describe('networkReport', () => {
  it('reports offline and missing inputs as attention or unknown', () => {
    const report = networkReport(
      scenario({ online: false, controls: null, profiles: null }),
      NOW,
    )
    expect(row(report, 'network')).toMatchObject({
      state: 'attention',
      reason: 'offline',
    })
    for (const check of ['core', 'profile', 'proxy', 'tun', 'routing'] as const)
      expect(row(report, check)).toMatchObject({
        state: 'unknown',
        reason: 'unknown',
      })
  })

  it('marks disabled proxy and TUN as off', () => {
    const report = networkReport(
      scenario({
        controls: controls({ proxy: false, owner: 'disabled', tun: false }),
      }),
      NOW,
    )
    expect(row(report, 'proxy')).toMatchObject({
      state: 'off',
      reason: 'off',
      repair: undefined,
    })
    expect(row(report, 'tun')).toMatchObject({
      state: 'off',
      reason: 'off',
      repair: undefined,
    })
  })

  it('flags a missing campus client', () => {
    const report = networkReport(
      scenario({ controls: controls({ campusAuto: true }) }),
      NOW,
    )
    expect(row(report, 'campus')).toMatchObject({
      state: 'attention',
      reason: 'missing',
    })
  })

  it('handles incomplete, unknown and partial components', () => {
    expect(row(networkReport(scenario(), NOW), 'components')).toMatchObject({
      state: 'ok',
      reason: 'available',
    })
    expect(
      row(
        networkReport(scenario({ components: components().slice(0, 5) }), NOW),
        'components',
      ),
    ).toMatchObject({ state: 'unknown', reason: 'unknown' })
    const unknown = ids.map((): ComponentState => 'installed')
    unknown[0] = 'unknown'
    expect(
      row(
        networkReport(scenario({ components: components(unknown) }), NOW),
        'components',
      ),
    ).toMatchObject({ state: 'unknown', reason: 'unknown' })
    const partial = ids.map((): ComponentState => 'installed')
    partial[2] = 'partial'
    expect(
      row(
        networkReport(scenario({ components: components(partial) }), NOW),
        'components',
      ),
    ).toMatchObject({ state: 'attention', reason: 'partial' })
  })

  it('keeps a trusted proxy managed, repairs a mismatch, ignores unknown owners', () => {
    expect(row(networkReport(scenario(), NOW), 'proxy')).toMatchObject({
      state: 'ok',
      reason: 'managed',
      repair: undefined,
    })
    expect(
      row(
        networkReport(
          scenario({ controls: controls({ owner: 'disabled', proxy: true }) }),
          NOW,
        ),
        'proxy',
      ),
    ).toMatchObject({
      state: 'attention',
      reason: 'mismatch',
      repair: 'proxyOn',
    })
    expect(
      row(
        networkReport(
          scenario({ controls: controls({ owner: 'unknown' }) }),
          NOW,
        ),
        'proxy',
      ),
    ).toMatchObject({ state: 'unknown', reason: 'unknown', repair: undefined })
  })

  it('reports conflicts and keeps the TUN repair', () => {
    const report = networkReport(
      scenario({
        controls: controls({ tun: true, tunReady: true }),
        campus: 'conflict',
        mesh: mesh({ route: 'conflict' }),
      }),
      NOW,
    )
    expect(row(report, 'tun')).toMatchObject({
      state: 'attention',
      reason: 'conflict',
      repair: 'tunOff',
    })
    expect(row(report, 'campus')).toMatchObject({
      state: 'attention',
      reason: 'conflict',
    })
    expect(row(report, 'mesh')).toMatchObject({
      state: 'attention',
      reason: 'conflict',
    })
  })

  it('flags an expired profile', () => {
    const expired = profile({
      extra: { upload: 0, download: 0, total: 0, expire: NOW / 1000 },
    })
    const report = networkReport(
      scenario({ profiles: { current: 'uid-1', items: [expired] } }),
      NOW,
    )
    expect(row(report, 'profile')).toMatchObject({
      state: 'attention',
      reason: 'expired',
    })
  })

  it('flags routes aimed at orphaned policy groups', () => {
    const routes: VisualRoute[] = [
      {
        kind: 'domain',
        value: 'old.example',
        target: 'RETIRED',
        enabled: true,
      },
    ]
    const report = networkReport(scenario({ routes, groups: ['PROXY'] }), NOW)
    expect(row(report, 'routing')).toMatchObject({
      state: 'attention',
      reason: 'removed',
    })
    const noGroups = networkReport(scenario({ routes, groups: null }), NOW)
    expect(row(noGroups, 'routing')).toMatchObject({
      state: 'unknown',
      reason: 'unknown',
    })
  })
})

describe('dnsHost', () => {
  it('normalizes valid hosts and rejects invalid DNS labels', () => {
    expect(dnsHost('  Example.COM  ')).toBe('example.com')
    for (const bad of [
      'localhost',
      '-bad.example.com',
      'bad-.example.com',
      'bad_label.example.com',
      'example.123',
      'http://example.com',
      'a b.example.com',
      'example.com:443',
    ])
      expect(dnsHost(bad)).toBeNull()
  })
})

describe('exportSummary', () => {
  it('exports only fixed enums and a timestamp', () => {
    const dns: DnsCheck = { ipv4: true, ipv6: false, elapsedMs: 12 }
    const routes: VisualRoute[] = [
      {
        kind: 'suffix',
        value: 'private.example',
        target: 'SECRET-GROUP',
        enabled: true,
      },
    ]
    const report = networkReport(
      scenario({
        routes,
        groups: ['SECRET-GROUP'],
        dns,
        peer: 'ok',
        mesh: mesh(),
      }),
      NOW,
    )
    const text = exportSummary(report)
    for (const secret of [
      'SECRET-GROUP',
      'private.example',
      'secret profile',
      'secret-user',
    ])
      expect(text).not.toContain(secret)
    const parsed: {
      schema: number
      checkedAt: string
      checks: Array<Record<string, unknown>>
    } = JSON.parse(text)
    expect(parsed.schema).toBe(1)
    expect(parsed.checkedAt).toBe(new Date(NOW).toISOString())
    expect(parsed.checks.length).toBe(report.rows.length)
    expect(
      parsed.checks.every(
        (entry) => Object.keys(entry).sort().join(',') === 'check,reason,state',
      ),
    ).toBe(true)
    expect(text).not.toContain('families')
    expect(text).not.toContain('repair')
  })
})
