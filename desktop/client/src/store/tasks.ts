import { useSyncExternalStore } from 'react'

import type {
  ComponentAction,
  ComponentOutcome,
  ExternalComponentId,
} from '@/services/bindings'

export type CommandTask =
  | 'scenes'
  | 'restore'
  | 'workspace'
  | 'diagnostics'
  | 'rules'
  | 'meshControl'
  | 'meshSetup'
  | 'meshPing'
  | 'meshConfigure'
  | 'meshLaunch'
  | 'campusLaunch'
  | 'campusConfigure'
  | 'profileUpdate'
  | 'profileImport'

export type TaskKind = CommandTask | ComponentAction | 'check' | 'refresh'
export type TaskResult =
  | ComponentOutcome
  | 'unverified'
  | 'partial'
  | 'failed'
  | 'busy'
export type TaskStatus = 'queued' | 'running' | 'confirming' | TaskResult

// Only store display enums and timestamps. Resource keys, arguments and native
// errors can contain subscription URLs, peer identities or pairing codes.
export type Task = Readonly<{
  id: number
  kind: TaskKind
  component?: ExternalComponentId
  status: TaskStatus
  createdAt: number
  startedAt?: number
  finishedAt?: number
}>

const historyLimit = 40
const listeners = new Set<() => void>()
let snapshot: readonly Task[] = []
let sequence = 0

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const getTasks = () => snapshot
export const useTasks = () => useSyncExternalStore(subscribe, getTasks)

function publish(tasks: readonly Task[]) {
  snapshot = tasks
  for (const listener of listeners) listener()
}

export function clearFinishedTasks() {
  publish(snapshot.filter((task) => task.finishedAt === undefined))
}

export function beginTask(
  kind: TaskKind,
  queued = false,
  component?: ExternalComponentId,
) {
  const id = ++sequence
  const createdAt = Date.now()
  publish([
    {
      id,
      kind,
      component,
      createdAt,
      status: queued ? 'queued' : 'running',
      startedAt: queued ? undefined : createdAt,
    },
    ...snapshot,
  ])
  return {
    start() {
      publish(
        snapshot.map((task) =>
          task.id === id && task.status === 'queued'
            ? { ...task, status: 'running', startedAt: Date.now() }
            : task,
        ),
      )
    },
    requestConfirmation(waiting: boolean) {
      const status = waiting ? 'confirming' : 'running'
      const current = snapshot.find((task) => task.id === id)
      if (
        !current ||
        current.status === status ||
        current.finishedAt !== undefined
      )
        return
      publish(
        snapshot.map((task) => (task === current ? { ...task, status } : task)),
      )
    },
    finish(status: TaskResult) {
      const next = snapshot.map((task) =>
        task.id === id && task.finishedAt === undefined
          ? { ...task, status, finishedAt: Date.now() }
          : task,
      )
      // A long-running operation may finish after 40 newer ones.
      const finished = next.filter((task) => task.finishedAt !== undefined)
      if (finished.length > historyLimit) {
        const oldest = finished.reduce((a, b) =>
          (a.finishedAt ?? Infinity) < (b.finishedAt ?? Infinity) ? a : b,
        )
        publish(next.filter((task) => task !== oldest))
      } else {
        publish(next)
      }
    },
  }
}
