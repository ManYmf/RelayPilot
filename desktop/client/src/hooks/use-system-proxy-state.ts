import { useDisplayedMixedPort } from '@/hooks/use-displayed-mixed-port'
import { useSystemState } from '@/hooks/use-system-state'
import { useVerge } from '@/hooks/use-verge'
import { useSystemData } from '@/providers/app-data-context'
import type { RelayProxyOwner } from '@/services/bindings'
import {
  getAutoProxy,
  getEmbeddedServerPort,
  getNetworkControls,
} from '@/services/cmds'
import { changeConnection, invalidateProxyState } from '@/services/connections'
import { useQuery } from '@/services/query-client'
import { requestService } from '@/services/service-request'
import { useSceneSession } from '@/store/scenes'
import getSystem from '@/utils/get-system'
import { tunStatus } from '@/utils/network-status'
import { profileTunScope } from '@/utils/profile-tun-scope'

export const useSystemProxyState = () => {
  const windows = getSystem() === 'windows'
  const { verge } = useVerge()
  const { runState, isLoading, isTunModeAvailable } = useSystemState()
  const { applying: pending } = useSceneSession()
  const { data: observed, error } = useQuery({
    queryKey: ['relaypilot-controls'],
    queryFn: () => getNetworkControls(false),
    enabled: windows,
    refetchInterval: 4000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: 1,
  })
  const controls = error ? undefined : observed

  const { sysproxy } = useSystemData()
  const displayedMixedPort = useDisplayedMixedPort()
  const { data: autoproxy } = useQuery({
    queryKey: ['getAutoProxy'],
    queryFn: getAutoProxy,
    enabled: !windows,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  })
  const { data: pacPort } = useQuery({
    queryKey: ['getEmbeddedServerPort'],
    queryFn: getEmbeddedServerPort,
    enabled: !windows && !!verge?.proxy_auto_config,
  })
  const host = verge?.proxy_host || '127.0.0.1'
  const localProxy = verge?.proxy_auto_config
    ? !!autoproxy?.enable &&
      !!pacPort &&
      autoproxy.url === `http://${host}:${pacPort}/commands/pac`
    : !!sysproxy?.enable && sysproxy.server === `${host}:${displayedMixedPort}`

  const owner: RelayProxyOwner | undefined = windows
    ? error
      ? 'unknown'
      : controls?.owner
    : localProxy
      ? 'merged'
      : 'disabled'
  const indicator = owner === 'merged'
  const coreReady = !isLoading && runState.mode !== 'NotRunning'
  const proxyDisabled =
    pending ||
    (!indicator &&
      (owner !== 'disabled' ||
        !coreReady ||
        runState.opInFlight ||
        (windows && (!controls?.profile || !controls.coreReady))))

  const configured = windows ? controls?.tun : verge?.enable_tun_mode
  const scopeOff = profileTunScope(verge, controls?.profile).mode === 'off'
  const tunDisabled =
    pending ||
    runState.opInFlight ||
    (windows && !controls) ||
    (!configured &&
      (scopeOff ||
        isLoading ||
        (windows &&
          (!controls?.profile ||
            (isTunModeAvailable &&
              (!controls.coreReady || !controls.tunReady))))))

  const toggleSystemProxy = (enabled: boolean) =>
    changeConnection(
      { enable_system_proxy: enabled },
      { expected: controls, autoClose: !!verge?.auto_close_connection },
    )

  const toggleTunMode = async (enabled: boolean) => {
    if (enabled && !isTunModeAvailable && !scopeOff) {
      requestService({
        reason: 'tunNeedsService',
        restore: { enable_tun_mode: true },
        profile: controls?.profile ?? undefined,
      })
      return
    }
    await changeConnection({ enable_tun_mode: enabled }, { expected: controls })
  }

  return {
    owner,
    indicator,
    proxyDisabled,
    toggleSystemProxy,
    tunEnabled: !!configured,
    tunStatus: tunStatus(
      scopeOff ? false : configured,
      isLoading ? null : runState,
    ),
    tunDisabled,
    toggleTunMode,
    scopeOff,
    pending,
    invalidateProxyState,
  } as const
}
