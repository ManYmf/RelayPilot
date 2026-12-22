import i18n from 'i18next'
import { closeAllConnections } from 'tauri-plugin-mihomo-api'

import { expireDiagnosis } from '@/store/diagnostics'
import { getSceneSession, setSceneSession } from '@/store/scenes'
import getSystem from '@/utils/get-system'
import { planScene, unchanged } from '@/utils/scene-plan'

import type { NetworkControls } from './bindings'
import {
  applyNetworkChange,
  getNetworkControls,
  patchVergeConfig,
} from './cmds'
import { mutate } from './mutate'
import { revalidateQueries } from './query-client'
import type { ServiceRequest } from './service-request'

type ConnectionPatch = NonNullable<ServiceRequest['restore']>

export const invalidateProxyState = () =>
  revalidateQueries([
    ['getSystemProxy'],
    ['getAutoProxy'],
    ['relaypilot-controls'],
  ])

export async function changeConnection(
  patch: ConnectionPatch,
  options: {
    expected?: NetworkControls
    profile?: string
    autoClose?: boolean
  } = {},
) {
  if (getSceneSession().applying)
    throw new Error(i18n.t(($) => $.center.result.busy))
  setSceneSession({ applying: true })
  try {
    await mutate(
      async () => {
        if (getSystem() !== 'windows') {
          await patchVergeConfig(patch)
          if (
            'enable_system_proxy' in patch &&
            !patch.enable_system_proxy &&
            options.autoClose
          ) {
            await mutate(() => closeAllConnections(), {
              id: 'close-all-connections',
              errorNotice: false,
            }).catch(() => {})
          }
          return
        }
        // A service restart invalidates the old snapshot, but must not
        // transfer a pending TUN request to another profile.
        const before = options.expected ?? (await getNetworkControls(false))
        if (options.profile && before.profile !== options.profile)
          throw new Error(i18n.t(($) => $.center.result.outdated))
        const change = {
          ...unchanged,
          ...('enable_system_proxy' in patch
            ? { proxy: patch.enable_system_proxy }
            : { tun: patch.enable_tun_mode }),
        }
        const [reason] = planScene(before, change).blocked
        if (reason) throw new Error(i18n.t(($) => $.center.block[reason]))
        const status = await applyNetworkChange(before, change)
        if (status !== 'applied')
          throw new Error(i18n.t(($) => $.center.result[status]))
      },
      { id: 'relaypilot-controls', errorNotice: false },
    )
  } finally {
    expireDiagnosis()
    // Failed commands may have changed the OS or the running core. Read
    // each cache independently without masking the original command result.
    await Promise.allSettled([
      invalidateProxyState(),
      revalidateQueries([['getVergeConfig'], ['getRuntimeConfig']]),
    ])
    setSceneSession({ applying: false })
  }
}
