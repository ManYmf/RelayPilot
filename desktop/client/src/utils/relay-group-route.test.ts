import { describe, expect, it } from 'vitest'

import { eligibleRelayNodes, smartRoutePath } from './relay-group-route'

type Member = { kind: 'node' | 'group'; name: string }
type Group = {
  name: string
  type: string
  now?: string | null
  members: readonly Member[]
}

const node = (name: string): Member => ({ kind: 'node', name })
const nested = (name: string): Member => ({ kind: 'group', name })
const group = (
  name: string,
  members: readonly Member[],
  options: { type?: string; now?: string | null } = {},
): Group => ({
  name,
  type: options.type ?? 'select',
  now: options.now,
  members,
})
const rule = (proxy: string) => ({ proxy })

it('offers only unambiguous proxy nodes from manual selector groups', () => {
  const proxy = (name: string) => ({
    kind: 'node' as const,
    name,
    recordId: name,
  })
  const selector = {
    name: 'Work',
    type: 'Selector',
    members: [
      proxy('A'),
      proxy('B'),
      { kind: 'group' as const, name: 'B' },
      proxy('C'),
      proxy('DIRECT'),
      proxy('D'),
      proxy('D'),
    ],
  }
  const records = {
    A: { type: 'Trojan' },
    B: { type: 'Vless' },
    D: { type: 'Vless' },
    DIRECT: { type: 'Direct' },
  }
  expect(eligibleRelayNodes(selector, records)).toEqual([proxy('A')])
  expect(eligibleRelayNodes({ ...selector, type: 'URLTest' }, records)).toEqual(
    [],
  )
  expect(eligibleRelayNodes({ ...selector, name: 'GLOBAL' }, records)).toEqual(
    [],
  )
})

describe('smartRoutePath: rule mode', () => {
  it('links a group named directly by a rule', () => {
    const groups = [group('A', [node('X')], { now: 'X' })]

    expect(smartRoutePath('rule', 'A', groups, undefined, [rule('A')])).toBe(
      'linked',
    )
  })

  it('links a group reached through selected nested groups', () => {
    const groups = [
      group('RuleTarget', [nested('Middle')], { now: 'Middle' }),
      group('Middle', [nested('A')], { now: 'A' }),
      group('A', [node('X')], { now: 'X' }),
    ]

    expect(
      smartRoutePath('rule', 'A', groups, undefined, [rule('RuleTarget')]),
    ).toBe('linked')
  })

  it('marks an unselected group member as potential', () => {
    const groups = [
      group('RuleTarget', [nested('A'), node('Other')], { now: 'Other' }),
      group('A', [node('X')], { now: 'X' }),
    ]

    expect(
      smartRoutePath('rule', 'A', groups, undefined, [rule('RuleTarget')]),
    ).toBe('potential')
  })

  it('treats load-balanced members as potential only', () => {
    const groups = [
      group('Balanced', [nested('A'), nested('B')], {
        type: 'load-balance',
        now: null,
      }),
      group('A', [node('A1')]),
      group('B', [node('B1')]),
    ]

    expect(
      smartRoutePath('rule', 'A', groups, undefined, [rule('Balanced')]),
    ).toBe('potential')
  })

  it('does not follow a node whose name matches a group', () => {
    const groups = [
      group('RuleTarget', [node('A')], { now: 'A' }),
      group('A', [node('X')], { now: 'X' }),
    ]

    expect(
      smartRoutePath('rule', 'A', groups, undefined, [rule('RuleTarget')]),
    ).toBe('unlinked')
  })

  it('does not link unrelated rules', () => {
    const groups = [
      group('Other', [node('B')], { now: 'B' }),
      group('A', [node('X')], { now: 'X' }),
    ]

    expect(
      smartRoutePath('rule', 'A', groups, undefined, [rule('Other')]),
    ).toBe('unlinked')
  })

  it('terminates when group selections contain a cycle', () => {
    const groups = [
      group('RuleTarget', [nested('A')], { now: 'A' }),
      group('A', [nested('B')], { now: 'B' }),
      group('B', [nested('A')], { now: 'A' }),
      group('C', [node('X')], { now: 'X' }),
    ]

    expect(
      smartRoutePath('rule', 'C', groups, undefined, [rule('RuleTarget')]),
    ).toBe('unlinked')
  })

  it('treats an empty rule snapshot as unlinked', () => {
    const groups = [group('A', [node('X')], { now: 'X' })]

    expect(smartRoutePath('rule', 'A', groups, undefined, [])).toBe('unlinked')
  })
})

describe('smartRoutePath: global mode', () => {
  it('links a group reached from GLOBAL', () => {
    const global = group('GLOBAL', [nested('A')], { now: 'A' })
    const groups = [group('A', [node('X')], { now: 'X' })]

    expect(smartRoutePath('global', 'A', groups, global, [rule('Other')])).toBe(
      'linked',
    )
  })

  it('ignores rules that reference the group', () => {
    const global = group('GLOBAL', [node('B')], { now: 'B' })
    const groups = [group('A', [node('X')], { now: 'X' })]

    expect(smartRoutePath('global', 'A', groups, global, [rule('A')])).toBe(
      'unlinked',
    )
  })

  it('marks an unselected GLOBAL member as potential', () => {
    const global = group('GLOBAL', [nested('A'), node('B')], { now: 'B' })
    const groups = [group('A', [node('X')], { now: 'X' })]

    expect(smartRoutePath('global', 'A', groups, global, [])).toBe('potential')
  })
})

describe('smartRoutePath: other modes', () => {
  it('returns direct in direct mode', () => {
    expect(smartRoutePath('direct', 'A', [], null, [rule('A')])).toBe('direct')
  })

  it('returns unknown when mode is missing', () => {
    const groups = [group('A', [node('X')], { now: 'X' })]

    expect(smartRoutePath(undefined, 'A', groups, undefined, [rule('A')])).toBe(
      'unknown',
    )
  })

  it('returns unknown when the rule snapshot is missing', () => {
    const groups = [group('A', [node('X')], { now: 'X' })]

    expect(smartRoutePath('rule', 'A', groups, undefined, undefined)).toBe(
      'unknown',
    )
  })
})
