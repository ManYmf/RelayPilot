import { expect, it } from 'vitest'

import { compareComponentVersion } from './component-version'

it.each([
  ['1.2.3.4', '1.2.4', 'available'],
  ['v2.0.0.0', '2.0.0', 'current'],
  ['1.10.0', '1.9.9', 'ahead'],
  ['1.2.3', 'v1.3.0-rc.1', 'unavailable'],
  ['1.2.3', null, 'unavailable'],
  ['1.2.3', '1.4.0.0', 'unavailable'],
  ['1.2.*', '1.4.0', 'unknown'],
  [null, '1.4.0', 'unknown'],
])('compares installed %s to official %s', (local, latest, expected) => {
  expect(compareComponentVersion(local, latest)).toBe(expected)
})

it.each([
  ['2.5.16.9', '2.5.16.31', 'available'],
  ['2.5.16', '2.5.16.1', 'available'],
  ['2.5.16.31', '2.5.16.9', 'ahead'],
  ['2.5.16.31', '2.5.16.31', 'current'],
  ['2.5.16.0', '2.5.16', 'current'],
  ['2.5.16.9', '2.5.16', 'ahead'],
  ['2.5.16.9', '2.5.16.2147483647', 'available'],
  ['2.5.16.9', '2.5.16.2147483648', 'unavailable'],
  ['2.5.16.9', '2.5.16.00000000001', 'unavailable'],
  ['2.5.16.9', 'v2.5.16.31', 'unavailable'],
  ['2.5.16.9', ' 2.5.16.31', 'unavailable'],
  ['2.5.16.9', '', 'unavailable'],
  ['2.5.16.9', null, 'unavailable'],
  ['2.5.16.9', '2.5.16.31-beta.1', 'unavailable'],
  ['2.5.16.9-rc.1', '2.5.16.31', 'unknown'],
  [null, '2.5.16.31', 'unknown'],
])('compares campus %s to portal %s', (local, latest, expected) => {
  expect(compareComponentVersion(local, latest, 'campus')).toBe(expected)
})
