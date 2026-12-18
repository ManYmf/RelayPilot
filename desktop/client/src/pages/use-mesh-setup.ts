import { useState } from 'react'

import type { MeshDevice } from '@/services/bindings'
import { dismissSetup, runSetup, useSetupSession } from '@/store/mesh-setup'

export type SetupRequest =
  | { action: 'pair'; peer: MeshDevice }
  | { action: 'enableRecovery'; peerId: string; identity: string }
  | { action: 'start' | 'undo' | 'disableRecovery' }

export function useMeshSetup() {
  const [request, setRequest] = useState<SetupRequest | null>(null)
  const session = useSetupSession()
  const close = () => {
    dismissSetup()
    setRequest(null)
  }
  return {
    ...session,
    request,
    setRequest,
    inProgress:
      !!session.status &&
      !['error', 'done', 'idle'].includes(session.status.stage),
    run: runSetup,
    close,
  }
}
