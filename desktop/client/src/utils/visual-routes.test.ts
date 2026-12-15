import { describe, expect, it } from 'vitest'

import { reordered, routeTargets, sameRules } from './visual-routes'

type Route = Parameters<typeof sameRules>[0][number]

const route = (overrides: Partial<Route> = {}): Route => ({
  kind: 'domain',
  value: 'example.com',
  target: 'DIRECT',
  enabled: true,
  ...overrides,
})

describe('routeTargets', () => {
  it('orders smart after DIRECT and REJECT, deduplicating known groups', () => {
    const targets = routeTargets(
      ['alpha', 'alpha', 'beta', 'GLOBAL', 'bad,name', 'bad(name)', ' padded'],
      'beta',
    )
    expect(targets).toEqual(['DIRECT', 'REJECT', 'beta', 'alpha'])
  })

  it('keeps group order and excludes empty, padded, control and reserved names', () => {
    expect(
      routeTargets([
        'zeta',
        '',
        ' ',
        'x\u0000',
        'GLOBAL',
        'DIRECT',
        'REJECT',
        'alpha',
        'zeta',
      ]),
    ).toEqual(['DIRECT', 'REJECT', 'zeta', 'alpha'])
  })

  it('does not duplicate a smart target already present in groups', () => {
    expect(routeTargets(['one', 'smart', 'two', 'smart'], 'smart')).toEqual([
      'DIRECT',
      'REJECT',
      'smart',
      'one',
      'two',
    ])
  })

  it('limits names by UTF-8 byte limit to group names', () => {
    const exact = 'é'.repeat(256)
    const over = 'é'.repeat(257)
    expect(routeTargets([exact, over])).toEqual(['DIRECT', 'REJECT', exact])
    expect(routeTargets(['a'.repeat(512), 'a'.repeat(513)])).toEqual([
      'DIRECT',
      'REJECT',
      'a'.repeat(512),
    ])
  })
})

describe('reordered', () => {
  it('swaps adjacent routes without mutating the input', () => {
    const rules = [
      route({ value: 'a' }),
      route({ value: 'b' }),
      route({ value: 'c' }),
    ]
    const next = reordered(rules, 1, -1)
    expect(next.map((rule) => rule.value)).toEqual(['b', 'a', 'c'])
    expect(rules.map((rule) => rule.value)).toEqual(['a', 'b', 'c'])
    expect(next).not.toBe(rules)
    expect(next[0]).toBe(rules[1])
    expect(next[1]).toBe(rules[0])
  })

  it('returns the input when either position is out of bounds', () => {
    const rules = [route({ value: 'a' }), route({ value: 'b' })]
    expect(reordered(rules, 0, -1)).toBe(rules)
    expect(reordered(rules, 1, 1)).toBe(rules)
    expect(reordered(rules, -1, 1)).toBe(rules)
    expect(reordered(rules, 2, 1)).toBe(rules)
    expect(reordered([], 0, 1)).toEqual([])
  })
})

describe('sameRules', () => {
  it('compares every field, including enabled', () => {
    const a = route()
    const b = route({ value: 'other.com', target: 'REJECT' })
    expect(sameRules([a, b], [route(), b])).toBe(true)
    expect(sameRules([a], [route({ enabled: false })])).toBe(false)
    expect(sameRules([a], [route({ target: 'REJECT' })])).toBe(false)
    expect(sameRules([a], [route({ value: 'other.com' })])).toBe(false)
    expect(sameRules([a], [route({ kind: 'suffix' })])).toBe(false)
  })

  it('treats different order and length as unequal', () => {
    const a = route({ value: 'a' })
    const b = route({ value: 'b' })
    expect(sameRules([a, b], [b, a])).toBe(false)
    expect(sameRules([a], [a, a])).toBe(false)
    expect(sameRules([], [])).toBe(true)
  })
})
