import { canRepair, expireDiagnosis } from '@/store/diagnostics'
import {
  getSceneSession,
  sceneById,
  sceneStore,
  setSceneSession,
  type SceneRequest,
  type Snapshot,
} from '@/store/scenes'
import { beginTask } from '@/store/tasks'
import {
  fields,
  planScene,
  sameValue,
  type ScenePlan,
} from '@/utils/scene-plan'

import type { ChangeStatus, NetworkChange } from './bindings'
import { applyNetworkChange, getNetworkControls } from './cmds'
import { mutate } from './mutate'
import { revalidateQueries } from './query-client'

export function requestChange(request: SceneRequest): NetworkChange {
  if (request.type === 'scene') return request.scene.change
  if (request.type === 'restore') return request.snapshot.inverse
  return request.change
}

export async function previewScene(request: SceneRequest) {
  const change = requestChange(request)
  const before = await getNetworkControls(change.mesh !== null)
  const preview = planScene(before, change)
  if (
    request.type === 'restore' &&
    request.snapshot.profile !== before.profile
  ) {
    preview.blocked.push('changed')
  }
  if (
    request.type === 'restore' &&
    change.mesh !== null &&
    (!request.snapshot.meshScope ||
      request.snapshot.meshScope !== before.meshScope)
  ) {
    preview.blocked.push('account')
  }
  if (request.type === 'repair' && !canRepair(request.report, before))
    preview.blocked.push('stale')
  return preview
}

export type SceneResult = ChangeStatus | 'noStorage'

function invalidateControls() {
  expireDiagnosis()
  void revalidateQueries([
    ['getVergeConfig'],
    ['getClashConfig'],
    ['getClashMode'],
    ['getSystemProxy'],
    ['getAutoProxy'],
    ['relay-proxy-owner'],
    'relaypilot-network-overview',
    'relaypilot-campus-status',
    'relaypilot-mesh-status',
    'relaypilot-line',
    'relaypilot-controls',
  ]).catch(() => {})
}

export async function applyScene(
  request: SceneRequest,
  plan: ScenePlan,
): Promise<SceneResult> {
  if (getSceneSession().applying) return 'busy'
  if (plan.blocked.length) return 'blocked'
  const target = requestChange(request)
  if (fields.some((field) => !sameValue(plan.change[field], target[field])))
    return 'outdated'
  const scene = request.type === 'scene' ? request.scene.id : null
  if (request.type === 'scene' && request.scene !== sceneById(scene))
    return 'outdated'
  if (
    request.type === 'restore' &&
    (plan.before.profile !== request.snapshot.profile ||
      (target.mesh !== null &&
        (!request.snapshot.meshScope ||
          request.snapshot.meshScope !== plan.before.meshScope)) ||
      !sceneStore.get().history.includes(request.snapshot))
  )
    return 'outdated'
  if (request.type === 'repair' && !canRepair(request.report, plan.before))
    return 'outdated'
  if (!plan.changes.length) return 'applied'

  setSceneSession({ applying: true })
  const task = beginTask(request.type === 'restore' ? 'restore' : 'scenes')
  try {
    const snapshot: Snapshot = {
      time: Date.now(),
      profile: plan.before.profile,
      meshScope: plan.inverse.mesh === null ? null : plan.before.meshScope,
      inverse: plan.inverse,
      scene,
      status: 'pending',
    }
    // Persist before dispatch. After an interrupted IPC, only the user may
    // decide whether to restore these settings, always with a fresh preview.
    const oldest = sceneStore.get().history[11]
    const saved = sceneStore.update((data) => ({
      ...data,
      history: [snapshot, ...data.history].slice(0, 12),
    }))
    if (!saved) {
      task.finish('failed')
      return 'noStorage'
    }
    let status: ChangeStatus = 'review'
    try {
      const result = await mutate(
        () => applyNetworkChange(plan.before, target),
        {
          id: 'relaypilot-controls',
          errorNotice: false,
        },
      )
      if (result.ok) status = result.value
    } catch {
      // A closed webview or transport failure is not proof of a rollback.
    }
    const recorded = sceneStore.update((data) => {
      const keep = status === 'applied' || status === 'review'
      const history = data.history.filter((entry) => entry !== snapshot)
      if (keep)
        history.unshift({
          ...snapshot,
          status: status === 'applied' ? 'applied' : 'review',
        })
      if (!keep && oldest && history.length < 12 && !history.includes(oldest))
        history.push(oldest)
      if (status === 'applied' && request.type === 'restore') {
        const index = history.indexOf(request.snapshot)
        if (index >= 0)
          history[index] = { ...request.snapshot, status: 'applied' }
      }
      return {
        ...data,
        history,
        last: status === 'applied' ? scene : data.last,
      }
    })
    invalidateControls()
    if (!recorded) status = 'review'
    task.finish(
      status === 'applied'
        ? 'completed'
        : status === 'review'
          ? 'unverified'
          : status === 'busy'
            ? 'busy'
            : 'failed',
    )
    return status
  } finally {
    setSceneSession({ applying: false })
  }
}
