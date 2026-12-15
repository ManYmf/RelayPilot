import { runComponentTask, updateSession } from '@/store/component-session'

import { getExternalComponents } from './cmds'
import { controlMesh } from './mesh'
import { fetchCacheData } from './query-client'

export const componentInventoryKey = 'relaypilot-external-components'

// The mesh page and component manager share one installer and one verification.
export const installTailscale = () =>
  runComponentTask(
    'install',
    async () => {
      updateSession({ report: null })
      const result = await controlMesh('install').catch(() => null)
      const inventory = await fetchCacheData(
        componentInventoryKey,
        getExternalComponents,
      ).catch(() => undefined)
      const after = inventory?.find((item) => item.id === 'tailscale')
      updateSession({ scanFailed: !after })
      if (!result) return 'failed'
      if (!result.ok) return 'busy'
      const outcome = after?.state === 'installed' ? 'completed' : 'unverified'
      updateSession({
        report: { name: 'Tailscale', result: outcome, stale: !after },
      })
      return outcome
    },
    'tailscale',
  )
