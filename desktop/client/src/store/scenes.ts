import { useSyncExternalStore } from 'react'

import type { NetworkChange } from '@/services/bindings'
import type { Report } from '@/utils/network-report'
import {
  builtins,
  fields,
  modes,
  type Scene,
  strategies,
} from '@/utils/scene-plan'

import { isOneOf, label, localPreferences, record } from './local-preferences'

export const triggerKinds = [
  'network',
  'campus',
  'editor',
  'resume',
  'online',
] as const
export type Trigger = {
  kind: (typeof triggerKinds)[number]
  name: string
  scene: string
  automatic: boolean
  enabled: boolean
}
export type Snapshot = {
  time: number
  profile: string | null
  meshScope?: string | null
  inverse: NetworkChange
  scene: string | null
  status: 'pending' | 'applied' | 'review'
}

type Preferences = {
  custom: Scene[]
  triggers: Trigger[]
  history: Snapshot[]
  last: string | null
}

function validStrategy(value: unknown) {
  if (isOneOf(strategies, value)) return true
  if (
    !record(value) ||
    Object.keys(value).length !== 1 ||
    !record(value.custom) ||
    Object.keys(value.custom).length !== 3
  )
    return false
  const { latency, jitter, failures } = value.custom
  const valid = (n: unknown, min: number) =>
    typeof n === 'number' && Number.isInteger(n) && n >= min && n <= 10
  return valid(latency, 1) && valid(jitter, 0) && valid(failures, 1)
}

export function validChange(value: unknown): value is NetworkChange {
  return (
    record(value) &&
    Object.keys(value).length === fields.length &&
    fields.every(
      (key) =>
        value[key] === null ||
        (key === 'mode'
          ? isOneOf(modes, value[key])
          : key === 'strategy'
            ? validStrategy(value[key])
            : typeof value[key] === 'boolean'),
    )
  )
}

function validPreferences(p: unknown): p is Preferences {
  if (
    !record(p) ||
    !Array.isArray(p.custom) ||
    p.custom.length > 24 ||
    !Array.isArray(p.triggers) ||
    p.triggers.length > 12 ||
    !Array.isArray(p.history) ||
    p.history.length > 12
  )
    return false
  const ids = new Set(builtins.map((s) => s.id))
  for (const scene of p.custom) {
    if (
      !record(scene) ||
      !label(scene.id) ||
      ids.has(scene.id) ||
      scene.preset !== undefined ||
      !label(scene.name) ||
      !validChange(scene.change)
    )
      return false
    ids.add(scene.id)
  }
  if (p.last !== null && (typeof p.last !== 'string' || !ids.has(p.last)))
    return false
  return (
    p.triggers.every(
      (t) =>
        record(t) &&
        isOneOf(triggerKinds, t.kind) &&
        (t.kind === 'network' ? label(t.name, 128) : t.name === '') &&
        typeof t.automatic === 'boolean' &&
        typeof t.enabled === 'boolean' &&
        typeof t.scene === 'string' &&
        ids.has(t.scene),
    ) &&
    p.history.every(
      (row) =>
        record(row) &&
        Number.isSafeInteger(row.time) &&
        (row.profile === null || label(row.profile, 256)) &&
        (row.meshScope == null ||
          (typeof row.meshScope === 'string' &&
            /^[a-f0-9]{64}$/.test(row.meshScope))) &&
        (row.scene === null || label(row.scene)) &&
        validChange(row.inverse) &&
        isOneOf(['pending', 'review', 'applied'], row.status),
    )
  )
}

export const sceneStore = localPreferences<Preferences>(
  'relaypilot.scenes',
  {
    custom: [],
    triggers: [],
    history: [],
    last: null,
  },
  validPreferences,
)
export const allScenes = (data: Preferences) => [...builtins, ...data.custom]
export const sceneById = (id: string | null) =>
  allScenes(sceneStore.get()).find((s) => s.id === id)

export function removeScene(id: string) {
  return sceneStore.update((data) => ({
    ...data,
    custom: data.custom.filter((s) => s.id !== id),
    triggers: data.triggers.filter((t) => t.scene !== id),
    last: data.last === id ? null : data.last,
  }))
}

export type SceneRequest =
  | { type: 'scene'; scene: Scene }
  | { type: 'restore'; snapshot: Snapshot }
  | { type: 'repair'; report: Report; change: NetworkChange }
  | { type: 'strategy'; change: NetworkChange }

type Session = {
  request: SceneRequest | null
  applying: boolean
  suggestion: Trigger | null
}
let session: Session = { request: null, applying: false, suggestion: null }
const listeners = new Set<() => void>()
export const getSceneSession = () => session
export function setSceneSession(patch: Partial<Session>) {
  session = { ...session, ...patch }
  for (const notify of listeners) notify()
}
function subscribe(notify: () => void) {
  listeners.add(notify)
  return () => listeners.delete(notify)
}
export const useSceneSession = () =>
  useSyncExternalStore(subscribe, getSceneSession)

export function requestScene(request: SceneRequest) {
  if (session.applying) return false
  setSceneSession({ request, suggestion: null })
  return true
}
