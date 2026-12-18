import { useSyncExternalStore } from 'react'

import type { MeshSetupStatus } from '@/services/bindings'
import {
  getMeshSetup,
  meshStatusKey,
  runMeshSetup,
  type SetupAction,
} from '@/services/mesh'
import { revalidateQuery } from '@/services/query-client'

import { beginTask } from './tasks'

const initial = {
  status: null as MeshSetupStatus | null,
  initialized: false,
  pollError: false,
  busy: false,
  cancelling: false,
}
let snapshot = initial
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setTimeout> | undefined
let revision = 0
let task: ReturnType<typeof beginTask> | undefined
let failures = 0

function publish(patch: Partial<typeof initial>) {
  snapshot = { ...snapshot, ...patch }
  for (const listener of listeners) listener()
}

function stopPolling() {
  revision++
  clearTimeout(timer)
}

function releaseIfIdle() {
  if (!listeners.size && !task && !snapshot.busy) {
    stopPolling()
    // Do not keep peer details or a previous dialog result after navigation.
    snapshot = initial
    failures = 0
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (listeners.size === 1 && !snapshot.initialized && !snapshot.busy)
    schedule(0)
  return () => {
    listeners.delete(listener)
    releaseIfIdle()
  }
}

export const useSetupSession = () =>
  useSyncExternalStore(subscribe, () => snapshot)

function accept(status: MeshSetupStatus) {
  failures = 0
  const active = !['error', 'done', 'idle'].includes(status.stage)
  if (active) {
    task ??= beginTask(
      status.operation === 'connectSsh' ? 'meshLaunch' : 'meshSetup',
    )
    task.requestConfirmation(status.stage === 'verify' && !snapshot.cancelling)
    publish({ status, initialized: true, pollError: false, busy: false })
    schedule(1000)
    return
  }
  // An initial status read can contain the last job from a previous webview.
  const tracked = !!task
  const cancelledLogin =
    snapshot.cancelling &&
    status.operation === 'connectSsh' &&
    status.stage === 'error' &&
    status.error === '已取消连接。'
  if (task) {
    task.finish(
      status.stage === 'done'
        ? status.warning
          ? 'partial'
          : 'completed'
        : status.stage === 'idle'
          ? 'unverified'
          : cancelledLogin ||
              (snapshot.cancelling && status.error === '已取消配对。')
            ? 'cancelled'
            : 'failed',
    )
    task = undefined
    void revalidateQuery(meshStatusKey)
  }
  publish({
    ...initial,
    initialized: true,
    status:
      tracked && status.stage !== 'idle' && !cancelledLogin ? status : null,
  })
  releaseIfIdle()
}

// One poller follows the native job across navigation. A confirmation or
// cancellation supersedes any status read that began before the command.
function schedule(delay: number) {
  stopPolling()
  const current = revision
  timer = setTimeout(async () => {
    try {
      const status = await getMeshSetup()
      if (current === revision) accept(status)
    } catch {
      if (current !== revision) return
      publish({ pollError: true })
      if (++failures >= 3 && !listeners.size) {
        task?.finish('unverified')
        task = undefined
        releaseIfIdle()
        return
      }
      schedule(failures < 3 ? 1000 : 5000)
    }
  }, delay)
}

export async function runSetup(
  action: SetupAction,
  peerId?: string | null,
  userOrCode?: string | null,
  recovery?: boolean | null,
  identity?: string | null,
) {
  const decision = action === 'confirm' || action === 'cancel'
  if (snapshot.busy || decision !== !!task) return
  stopPolling()
  if (!decision)
    task = beginTask(action === 'connectSsh' ? 'meshLaunch' : 'meshSetup')
  publish({ busy: true })
  try {
    const result = await runMeshSetup(
      action,
      peerId,
      userOrCode,
      recovery,
      identity,
    )
    if (result.ok) {
      if (action === 'cancel') publish({ cancelling: true })
      accept(result.value)
      return
    }
    if (!decision) task?.finish('busy')
  } catch {
    // A rejected confirmation leaves the existing pairing active.
    if (!decision) task?.finish('failed')
  }
  if (!decision) task = undefined
  publish({ busy: false })
  if (task || !snapshot.initialized) schedule(1000)
  releaseIfIdle()
}

export function dismissSetup() {
  if (!task && !snapshot.busy) publish({ status: null })
}
