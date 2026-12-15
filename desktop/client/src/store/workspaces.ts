import { useSyncExternalStore } from 'react'

import type { ExternalComponentId } from '@/services/bindings'

import { isOneOf, label, localPreferences, record } from './local-preferences'

export const tools = ['code', 'ssh', 'sftp', 'rdp', 'web'] as const
export type Tool = (typeof tools)[number]
export type Workspace = {
  id: string
  title: string
  tool: Tool
  identity: string
  location: string
  favorite: boolean
  opened: number | null
}

export function safeSite(value: string) {
  if (
    !label(value, 1024) ||
    !/^https:\/\/[^/]/i.test(value) ||
    /[?#\\\s]/u.test(value)
  )
    return false
  try {
    const site = new URL(value)
    return (
      site.protocol === 'https:' &&
      !!site.hostname &&
      !site.username &&
      !site.password &&
      !site.search &&
      !site.hash &&
      !value.slice(8).split('/')[0].includes('@')
    )
  } catch {
    return false
  }
}

export function validFolder(input: string) {
  const path = input.replaceAll('\\', '/')
  const body = /^[a-z]:\//i.test(path) ? path.slice(2) : path
  return (
    label(input, 512) &&
    new TextEncoder().encode(path).length <= 512 &&
    body.startsWith('/') &&
    !body.startsWith('//') &&
    !/[:*?"|<>]/.test(body) &&
    !body.split('/').some((part) => part.endsWith('.') || part.endsWith(' '))
  )
}

export function validWorkspace(item: unknown): item is Workspace {
  if (
    !record(item) ||
    !label(item.id, 64) ||
    !label(item.title) ||
    !isOneOf(tools, item.tool) ||
    typeof item.favorite !== 'boolean' ||
    (item.opened !== null && !Number.isSafeInteger(item.opened)) ||
    typeof item.identity !== 'string' ||
    typeof item.location !== 'string'
  )
    return false
  if (item.tool === 'web')
    return item.identity === '' && safeSite(item.location)
  return (
    /^[a-f0-9]{64}$/.test(item.identity) &&
    (item.tool === 'code' ? validFolder(item.location) : item.location === '')
  )
}

export const workspaces = localPreferences<Workspace[]>(
  'relaypilot.workspaces',
  [],
  (value): value is Workspace[] =>
    Array.isArray(value) &&
    value.length <= 48 &&
    value.every(validWorkspace) &&
    new Set(value.map((item) => item.id)).size === value.length,
)

export function byRecent(items: Workspace[]) {
  return [...items].sort((a, b) => (b.opened ?? 0) - (a.opened ?? 0))
}

type LaunchResult =
  | 'busy'
  | 'component'
  | 'inventory'
  | 'unavailable'
  | 'device'
  | 'account'
  | 'offline'
  | 'route'
  | 'failed'
  | 'started'
  | 'noStorage'
type LaunchState =
  | {
      id: string
      status: LaunchResult | 'opening'
      missing?: ExternalComponentId[]
    }
  | {
      id: string
      status: 'waiting'
      workspace: Workspace
      missing?: ExternalComponentId[]
    }
let launch: LaunchState | null = null
const listeners = new Set<() => void>()
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export const getLaunch = () => launch
export function setLaunch(state: LaunchState | null) {
  launch = state
  for (const notify of listeners) notify()
}
export const useLaunch = () => useSyncExternalStore(subscribe, getLaunch)
