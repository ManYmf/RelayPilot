import { useCallback, useEffect, useState } from 'react'

import type { MeshDevice, MeshSetupStatus } from '@/services/bindings'
import {
  getMeshSetup,
  meshStatusKey,
  runMeshSetup,
  type SetupAction,
} from '@/services/mesh'
import { revalidateQuery } from '@/services/query-client'

export type SetupRequest =
  | { action: 'pair'; peer: MeshDevice }
  | { action: 'start' | 'undo' }

const active = (status: MeshSetupStatus) =>
  !['error', 'done', 'idle'].includes(status.stage)

export function useMeshSetup() {
  const [request, setRequest] = useState<SetupRequest | null>(null)
  const [status, setStatus] = useState<MeshSetupStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [pollError, setPollError] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [initialized, setInitialized] = useState(false)

  const update = useCallback((result: MeshSetupStatus) => {
    setPollError(false)
    setStatus(result.stage === 'idle' ? null : result)
    if (!active(result)) {
      setCancelling(false)
      void revalidateQuery(meshStatusKey)
      if (result.stage === 'idle') setRequest(null)
    }
  }, [])

  // Resume an ongoing pairing after navigation. Never redisplay an old result
  // or let a slow status response replace a newer confirmation.
  useEffect(() => {
    if (busy || (initialized && (!status || !active(status)))) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const next = await getMeshSetup()
        if (disposed) return
        if (initialized || active(next)) update(next)
        setInitialized(true)
        setPollError(false)
      } catch {
        if (disposed) return
        setPollError(true)
        timer = setTimeout(poll, 1000)
      }
    }
    timer = setTimeout(poll, initialized ? 1000 : 0)
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [initialized, status, busy, update])

  const run = async (
    action: SetupAction,
    peerId?: string | null,
    userOrCode?: string | null,
  ) => {
    setBusy(true)
    try {
      const result = await runMeshSetup(action, peerId, userOrCode)
      if (result.ok) {
        if (action === 'cancel') setCancelling(true)
        update(result.value)
      }
    } catch {
      // mutate reports the failure, then polling resumes.
    } finally {
      setBusy(false)
    }
  }
  const close = () => {
    setStatus(null)
    setRequest(null)
  }
  return {
    initialized,
    request,
    setRequest,
    status,
    busy,
    cancelling,
    inProgress: !!status && active(status),
    pollError,
    run,
    close,
  }
}
