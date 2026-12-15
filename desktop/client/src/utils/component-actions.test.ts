import { expect, it } from 'vitest'

import type { ExternalComponent } from '@/services/bindings'

import {
  actionLabel,
  componentActions,
  serverNeedsStop,
  verifiedOutcome,
} from './component-actions'

const installed: ExternalComponent = {
  id: 'sshServer',
  state: 'installed',
  standalone: false,
  version: '1.2.0',
  running: null,
}
const missing = { ...installed, state: 'missing' as const, version: null }

it('requires a confirmed stopped server before removal', () => {
  expect(serverNeedsStop(installed)).toBe(true)
  expect(serverNeedsStop({ ...installed, running: true })).toBe(true)
  expect(serverNeedsStop({ ...installed, running: false })).toBe(false)
})

it.each([
  ['campus', 'install', undefined, 'install'],
  ['campus', 'install', true, 'installPackage'],
  ['campus', 'update', undefined, 'update'],
  ['campus', 'update', true, 'updatePackage'],
  ['campus', 'uninstall', true, 'uninstall'],
  ['code', 'update', true, 'update'],
  ['sshClient', 'update', false, 'windowsUpdate'],
] as const)(
  'labels %s %s with local installer %s',
  (id, action, local, expected) => {
    expect(actionLabel(id, action, local)).toBe(expected)
  },
)

it('only offers supported actions for a detected installation', () => {
  expect(componentActions(missing, true)).toEqual(['install'])
  expect(componentActions(installed, true)).toEqual(['update', 'uninstall'])
  expect(componentActions({ ...installed, state: 'partial' }, true)).toEqual([])
  expect(componentActions({ ...installed, state: 'unknown' }, true)).toEqual([])
  expect(componentActions({ ...installed, standalone: true }, true)).toEqual([])
  expect(componentActions({ ...installed, id: 'extension' }, false)).toEqual([])
})

it('requires observed changes for completed operations', () => {
  expect(verifiedOutcome(missing, 'install', 'completed', missing)).toBe(
    'unverified',
  )
  expect(verifiedOutcome(installed, 'uninstall', 'completed', installed)).toBe(
    'unverified',
  )
  expect(verifiedOutcome(installed, 'update', 'completed', installed)).toBe(
    'unverified',
  )
  expect(verifiedOutcome(installed, 'update', 'completed')).toBe('unverified')
  expect(
    verifiedOutcome(installed, 'update', 'completed', {
      ...installed,
      version: '1.10.0',
    }),
  ).toBe('completed')
  expect(verifiedOutcome(installed, 'uninstall', 'completed', missing)).toBe(
    'completed',
  )
  expect(verifiedOutcome(missing, 'install', 'completed', installed)).toBe(
    'completed',
  )
})

it.each(['openedSettings', 'cancelled', 'restartRequired'] as const)(
  'does not report %s as completed',
  (outcome) => {
    expect(verifiedOutcome(installed, 'update', outcome, installed)).toBe(
      outcome,
    )
  },
)
