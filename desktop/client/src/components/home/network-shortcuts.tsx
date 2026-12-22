import {
  ChevronRightRounded,
  HubOutlined,
  LanguageRounded,
  PublicRounded,
  SchoolOutlined,
} from '@mui/icons-material'
import { Button } from '@mui/material'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { useNetworkCopy } from '@/hooks/use-network-copy'
import { useRecentObservation } from '@/hooks/use-recent-observation'
import { navigationItems } from '@/pages/_navigation-meta'
import { useClashConfigData, useRulesData } from '@/providers/app-data-context'
import { getNetworkOverview } from '@/services/cmds'
import { useQuery } from '@/services/query-client'
import { networkStatus } from '@/utils/network-status'
import { routeSummary } from '@/utils/network-summary'

export type NetworkPins = { pinCampus: boolean; pinMesh: boolean }

export function NetworkShortcuts({
  pinCampus,
  pinMesh,
  visible,
}: NetworkPins & { visible: boolean }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { data, error } = useQuery({
    queryKey: 'relaypilot-network-overview',
    queryFn: getNetworkOverview,
    enabled: visible,
    refetchInterval: 15000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: 1,
  })
  const campusFresh = useRecentObservation(data?.campusObservedAt)
  const meshFresh = useRecentObservation(data?.meshObservedAt)
  const { campus, mesh, showCampus, showMesh } = networkStatus(
    data,
    !error && campusFresh,
    !error && meshFresh,
  )
  const copy = useNetworkCopy()
  const { clashConfig } = useClashConfigData()
  const { rules, hasRulesSnapshot } = useRulesData()
  const summary = routeSummary(
    clashConfig?.mode?.toLowerCase(),
    hasRulesSnapshot ? rules : undefined,
  )

  return (
    <div className="relay-overview__networks">
      <Button
        startIcon={<LanguageRounded />}
        endIcon={<ChevronRightRounded />}
        onClick={() => navigate(navigationItems.rules.path)}
      >
        {copy('国内规则', 'CN rules')}
        <strong>{summary.domestic ?? copy('按订阅', 'Profile')}</strong>
      </Button>
      <Button
        startIcon={<PublicRounded />}
        endIcon={<ChevronRightRounded />}
        onClick={() => navigate(navigationItems.proxies.path)}
      >
        {summary.international
          ? copy('境外规则', 'Overseas rules')
          : copy('默认规则', 'Fallback rule')}
        <strong>
          {summary.international ??
            summary.fallback ??
            copy('按订阅', 'Profile')}
        </strong>
      </Button>
      {(pinMesh || showMesh) && (
        <Button
          startIcon={<HubOutlined />}
          endIcon={<ChevronRightRounded />}
          onClick={() => navigate(navigationItems.mesh.path)}
          data-status={mesh}
        >
          {t(navigationItems.mesh.label)}
          <strong>
            {mesh === 'running' && data?.meshOnline != null
              ? t('center.home.online', { count: data.meshOnline })
              : mesh === 'conflict'
                ? t('connections.mesh.route.conflict')
                : mesh === 'unknown'
                  ? t('center.home.wait')
                  : t(`connections.mesh.state.${mesh}`)}
          </strong>
        </Button>
      )}
      {(pinCampus || showCampus) && (
        <Button
          startIcon={<SchoolOutlined />}
          endIcon={<ChevronRightRounded />}
          onClick={() => navigate(navigationItems.campus.path)}
          data-status={campus}
        >
          {t(navigationItems.campus.label)}
          <strong>
            {campus === 'unknown'
              ? t('center.home.wait')
              : t(`connections.mesh.vpn.${campus}`)}
          </strong>
        </Button>
      )}
    </div>
  )
}
