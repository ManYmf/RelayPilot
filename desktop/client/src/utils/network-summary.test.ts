import { expect, it } from 'vitest'

import { routeSummary } from './network-summary'

it('keeps default and overseas rule targets distinct and respects direct and global modes', () => {
  const rules = [
    { type: 'GeoIP', payload: 'CN', proxy: 'DIRECT' },
    { type: 'Match', payload: '', proxy: 'Default' },
  ]
  expect(routeSummary('rule', rules)).toEqual({
    domestic: 'DIRECT',
    fallback: 'Default',
  })
  expect(
    routeSummary('rule', [
      { type: 'GeoSite', payload: 'geolocation-!cn', proxy: 'Overseas' },
      ...rules,
    ]).international,
  ).toBe('Overseas')
  expect(routeSummary('direct', rules).international).toBe('DIRECT')
  expect(routeSummary('global', rules).domestic).toBe('GLOBAL')
  expect(routeSummary('rule', undefined)).toEqual({})
})
