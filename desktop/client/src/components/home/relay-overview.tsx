import {
  ArrowDownwardRounded,
  ArrowUpwardRounded,
  PowerSettingsNewRounded,
} from '@mui/icons-material'
import { Box, Button, Stack, Typography } from '@mui/material'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { useProfiles } from '@/hooks/use-profiles'
import { useSystemProxyState } from '@/hooks/use-system-proxy-state'
import { useSystemState } from '@/hooks/use-system-state'
import { useTrafficData } from '@/hooks/use-traffic-data'
import { useVerge } from '@/hooks/use-verge'
import { useVisibility } from '@/hooks/use-visibility'
import {
  useClashConfigData,
  useProxiesData,
  useRulesData,
} from '@/providers/app-data-context'
import { getRelayMonitorStatus, getRelayProxyOwner } from '@/services/cmds'
import { showNotice } from '@/services/notice-service'
import { useQuery } from '@/services/query-client'
import parseTraffic from '@/utils/parse-traffic'
import { smartRoutePath } from '@/utils/relay-group-route'

export function RelayOverview() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { current, profiles } = useProfiles()
  const { toggleSystemProxy } = useSystemProxyState()
  const { verge } = useVerge()
  const { runState, isLoading, isTunModeAvailable } = useSystemState()
  const visible = useVisibility()
  const {
    response: { data: traffic },
  } = useTrafficData({ enabled: visible })
  const [pending, setPending] = useState(false)
  const ready = !isLoading && runState.mode !== 'NotRunning'
  const tun = !!verge?.enable_tun_mode && isTunModeAvailable && ready
  const {
    data: observed,
    error: ownerError,
    refetch: refreshOwner,
  } = useQuery({
    queryKey: ['relay-proxy-owner'],
    queryFn: getRelayProxyOwner,
    enabled: visible,
    refetchInterval: 4000,
    refetchOnWindowFocus: true,
    retry: 1,
  })
  const owner = ownerError ? 'unknown' : observed
  const merged = owner === 'merged'
  const smartGroup = current?.smart_group
  const { data: monitor, error: monitorError } = useQuery({
    queryKey: ['relay-monitor', current?.uid, smartGroup],
    queryFn: getRelayMonitorStatus,
    enabled: visible && !!smartGroup,
    refetchInterval: 3000,
    refetchOnWindowFocus: true,
    retry: 1,
  })
  const monitoring =
    !monitorError &&
    monitor?.stage === 'monitoring' &&
    monitor.profileUid === current?.uid &&
    monitor.group === smartGroup
  const { proxyView, isProxyViewError } = useProxiesData()
  const { clashConfig } = useClashConfigData()
  const { rules, hasRulesSnapshot } = useRulesData()
  const route = useMemo(() => {
    if (!smartGroup || !ready || !proxyView || isProxyViewError)
      return 'unknown'
    return smartRoutePath(
      clashConfig?.mode,
      smartGroup,
      proxyView.groups,
      proxyView.global,
      hasRulesSnapshot ? rules : undefined,
    )
  }, [
    smartGroup,
    ready,
    proxyView,
    isProxyViewError,
    clashConfig?.mode,
    rules,
    hasRulesSnapshot,
  ])
  const hasProfile = !!current || !!profiles?.current
  const needsProfile = !!profiles && !hasProfile && !merged
  const changeProxy = async () => {
    if (needsProfile) {
      navigate('/profile')
      return
    }
    setPending(true)
    try {
      const actual = await getRelayProxyOwner()
      if (actual === owner) await toggleSystemProxy(actual !== 'merged')
      await refreshOwner()
    } catch (error) {
      showNotice.error(error)
    } finally {
      setPending(false)
    }
  }

  return (
    <Box
      component="section"
      className="relay-overview"
      aria-label={t('home.relay.overview')}
    >
      <Box className="relay-overview__main">
        <Box className="relay-overview__copy">
          <Typography component="div" className="relay-overview__label">
            <span
              className={
                merged || tun ? 'relay-dot relay-dot--live' : 'relay-dot'
              }
            />
            {t('home.relay.overview')}
          </Typography>
          <Typography
            component="h2"
            className="relay-overview__title"
            aria-live="polite"
          >
            {t(`home.relay.owner.${owner ?? 'checking'}`)}
          </Typography>
          <Typography component="div" className="relay-overview__profile">
            {current?.name || t('home.relay.noProfile')}
            {tun && ` · ${t('home.relay.state.tun')}`}
            {!isLoading && !ready && ` · ${t('home.relay.state.offline')}`}
          </Typography>
        </Box>
        <Button
          variant="contained"
          className="relay-overview__connect"
          startIcon={<PowerSettingsNewRounded />}
          onClick={changeProxy}
          disabled={
            pending ||
            (!needsProfile && (!owner || (!merged && (!ready || !hasProfile))))
          }
        >
          {t(
            pending
              ? 'home.relay.working'
              : needsProfile
                ? 'home.relay.import'
                : merged
                  ? 'home.relay.stop'
                  : 'home.relay.start',
          )}
        </Button>
      </Box>
      <Box className="relay-overview__smart">
        <Box sx={{ flex: '1 1 180px', minWidth: 0, overflowWrap: 'anywhere' }}>
          <strong>{t('proxies.page.smartGroup.title')}</strong>
          <span>
            {smartGroup
              ? t(monitoring ? 'home.relay.detecting' : 'home.relay.waiting', {
                  group: smartGroup,
                  node: monitor?.node || '—',
                })
              : t('home.relay.manual')}
          </span>
          {smartGroup && (
            <div className="relay-overview__path">
              {t(`home.relay.path.${route}`)}
            </div>
          )}
        </Box>
        {current && (
          <Button size="small" onClick={() => navigate('/proxies')}>
            {t('home.relay.manage')}
          </Button>
        )}
      </Box>
      <Box className="relay-overview__rates">
        {(['down', 'up'] as const).map((direction) => {
          const [value, unit] = parseTraffic(traffic?.[direction] ?? 0)
          return (
            <Stack
              key={direction}
              direction="row"
              sx={{ alignItems: 'center' }}
              spacing={1}
            >
              {direction === 'down' ? (
                <ArrowDownwardRounded fontSize="small" />
              ) : (
                <ArrowUpwardRounded fontSize="small" />
              )}
              <span>
                {t(
                  direction === 'down'
                    ? 'home.components.traffic.metrics.downloadSpeed'
                    : 'home.components.traffic.metrics.uploadSpeed',
                )}
              </span>
              <strong>{ready ? value : '—'}</strong>
              {ready && <small>{unit}/s</small>}
            </Stack>
          )
        })}
      </Box>
    </Box>
  )
}
