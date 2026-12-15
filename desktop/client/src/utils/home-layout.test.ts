import { describe, expect, it } from 'vitest'

import {
  defaults,
  homeLayout,
  moduleIds,
  saveHomeLayout,
  visibleModules,
} from './home-layout'

type Input = Parameters<typeof homeLayout>[0]
const input = (value: unknown) => value as Input

describe('homeLayout', () => {
  it('returns defaults for missing or malformed input', () => {
    for (const value of [undefined, null, 'layout', 42, []]) {
      expect(homeLayout(input(value))).toEqual(defaults)
    }
  })

  it('preserves unrecognized data from other layouts', () => {
    const legacy = input({ home_cards: ['proxy', 'health'] })
    const layout = homeLayout(legacy)
    expect(layout.order).toContain('proxy')
    expect(new Set(layout.order)).toEqual(new Set(moduleIds))
    expect(saveHomeLayout(legacy, layout)).toMatchObject({
      home_cards: ['proxy', 'health'],
    })
  })

  it('sanitises malformed and duplicated order entries', () => {
    expect(homeLayout(input({ order: 'proxy' })).order).toEqual(defaults.order)
    const layout = homeLayout(
      input({ order: ['history', 'nope', 'proxy', 'history', 7] }),
    )
    expect(layout.order.slice(0, 2)).toEqual(['history', 'proxy'])
    expect(layout.order).toHaveLength(moduleIds.length)
    expect(new Set(layout.order)).toEqual(new Set(moduleIds))
  })

  it('falls back on malformed wide sizes and dedupes valid ones', () => {
    expect(homeLayout(input({ wide: 'traffic' })).wide).toEqual(defaults.wide)
    expect(
      homeLayout(input({ wide: ['proxy', 'proxy', 'nope'] })).wide,
    ).toEqual(['proxy'])
  })

  it('keeps saved booleans, including pins, and unknown saved values', () => {
    const saved = homeLayout(
      input({ proxy: false, test: true, pinCampus: false, theme: 'dark' }),
    )
    expect(saved.proxy).toBe(false)
    expect(saved.test).toBe(true)
    expect(saved.pinCampus).toBe(false)
    expect(saved.pinMesh).toBe(defaults.pinMesh)
    expect(saved).not.toHaveProperty('theme')
  })

  it('migrates a legacy layout to pro when card flags exist', () => {
    expect(homeLayout(input({})).compact).toBe(true)
    expect(homeLayout(input({ proxy: false })).compact).toBe(false)
    expect(homeLayout(input({ proxy: false, compact: true })).compact).toBe(
      true,
    )
    expect(homeLayout(input({ compact: 'yes' })).compact).toBe(true)
  })

  it('filters compact and visible modules without losing pro cards', () => {
    const compact = homeLayout(input({ compact: true, test: true }))
    expect(visibleModules(compact)).toContain('network')
    expect(visibleModules(compact)).not.toContain('test')

    const pro = homeLayout(input({ test: true, proxy: false, compact: false }))
    expect(visibleModules(pro)).toContain('test')
    expect(visibleModules(pro)).not.toContain('proxy')
  })

  it('merges saves over the previous object without mutating it', () => {
    const previous = input({ home_cards: ['proxy'], __v: 3, compact: false })
    const next = homeLayout(previous)
    const saved = saveHomeLayout(previous, next)
    expect(saved).toMatchObject({
      home_cards: ['proxy'],
      __v: 3,
      compact: false,
    })
    expect(previous).toMatchObject({ home_cards: ['proxy'], __v: 3 })
    expect(saveHomeLayout(undefined, next)).toEqual(next)
  })
})
