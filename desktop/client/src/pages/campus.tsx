import {
  ArrowForwardRounded,
  ContentCopyRounded,
  LanguageRounded,
  OpenInNewRounded,
  RefreshRounded,
} from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  List,
  Paper,
  Stack,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { BasePage } from '@/components/base'
import { CampusSplitPanel } from '@/components/center/campus-split'
import { CampusSwitch } from '@/components/setting/mods/campus-switch'
import { ComponentManagerLink } from '@/components/shared/component-manager-link'
import { useNetworkObservation } from '@/hooks/use-network'
import type { CampusRoute, CampusStatus } from '@/services/bindings'
import {
  campusRouteKey,
  campusStatusKey,
  copyCampusPortal,
  getCampusRoute,
  getCampusStatus,
  launchCampusClient,
} from '@/services/campus'
import { campusPortal, openNetworkSite } from '@/services/network-tools'
import { useQuery } from '@/services/query-client'
import getSystem from '@/utils/get-system'

import { navigationItems } from './_navigation-meta'

const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }

function clientState(
  status: CampusStatus | undefined,
  route: CampusRoute | undefined,
) {
  if (route === 'connected' || route === 'conflict') return route
  if (status?.stage === 'campus') return 'campus'
  if (!status) return 'unknown'
  if (!status.installed) return 'missing'
  if (!route) return 'checking'
  return route
}

export default function CampusPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const windows = getSystem() === 'windows'
  const [opening, setOpening] = useState(false)
  const client = useQuery({
    queryKey: campusStatusKey,
    queryFn: getCampusStatus,
    enabled: windows,
    refetchOnWindowFocus: true,
  })
  const network = useNetworkObservation(campusRouteKey, getCampusRoute, windows)
  const status = client.error ? undefined : client.data
  const installed = !!status?.installed
  const state = !windows
    ? 'portal'
    : client.isPending
      ? 'checking'
      : clientState(status, network.error ? 'unknown' : network.data)
  const refresh = () => {
    void client.refetch()
    void network.refetch()
  }
  const openClient = async () => {
    if (!installed) {
      if (windows) navigate(navigationItems.components.path)
      else openNetworkSite('campus')
      return
    }
    setOpening(true)
    try {
      await launchCampusClient()
    } catch {
      void client.refetch()
    } finally {
      setOpening(false)
    }
  }
  return (
    <BasePage
      title={t('layout.components.navigation.tabs.campus')}
      contentStyle={{ padding: 16 }}
      header={
        <Box sx={row}>
          <ComponentManagerLink />
          {windows && (
            <Button
              size="small"
              startIcon={<RefreshRounded />}
              disabled={client.isFetching || network.isFetching}
              onClick={refresh}
            >
              {t('shared.actions.refresh')}
            </Button>
          )}
        </Box>
      }
    >
      <Stack spacing={1.75} sx={{ overflowWrap: 'anywhere' }}>
        <Box
          component="section"
          className="relay-overview"
          sx={{ '&.relay-overview': { mb: 0 } }}
        >
          <Box className="relay-overview__main">
            <Box className="relay-overview__copy">
              <Typography component="div" className="relay-overview__label">
                <span
                  className={
                    state === 'connected'
                      ? 'relay-dot relay-dot--live'
                      : 'relay-dot'
                  }
                />
                {t('connections.campus.client')}
              </Typography>
              <Typography
                component="h2"
                className="relay-overview__title"
                aria-live="polite"
              >
                {t(`connections.campus.state.${state}`)}
              </Typography>
              <Typography className="relay-overview__profile">
                {t(`connections.campus.hint.${state}`)}
              </Typography>
            </Box>
            {(installed || state === 'missing' || state === 'portal') && (
              <Button
                variant="contained"
                className="relay-overview__connect"
                sx={{ textTransform: 'none' }}
                disabled={opening}
                onClick={() => void openClient()}
                endIcon={
                  installed ? undefined : windows ? (
                    <ArrowForwardRounded />
                  ) : (
                    <OpenInNewRounded />
                  )
                }
              >
                {opening
                  ? t('connections.campus.opening')
                  : installed
                    ? t('connections.campus.launch')
                    : t(
                        windows
                          ? 'connections.campus.install'
                          : 'connections.campus.download',
                      )}
              </Button>
            )}
          </Box>
          <Box className="relay-overview__smart">
            <span>{t('connections.campus.address')}</span>
            <Box component="code" sx={{ userSelect: 'text' }}>
              {campusPortal}
            </Box>
            <Button
              size="small"
              startIcon={<ContentCopyRounded />}
              onClick={() => void copyCampusPortal().catch(() => {})}
            >
              {t('connections.campus.copy')}
            </Button>
          </Box>
        </Box>
        {windows && <CampusSplitPanel key="campus-split" />}
        {status &&
          !installed &&
          (state === 'connected' || state === 'conflict') && (
            <Alert severity="info">{t('connections.campus.customPath')}</Alert>
          )}
        <Paper
          variant="outlined"
          sx={{ ...row, p: 2, gap: 2, borderRadius: 2 }}
        >
          <LanguageRounded color="primary" />
          <Box sx={{ flex: '1 1 245px', minWidth: 0 }}>
            <Typography
              component="h2"
              variant="subtitle1"
              sx={{ fontWeight: 650 }}
            >
              {t('connections.campus.web')}
            </Typography>
            <Typography variant="body2" color="text.secondary">
              {t('connections.campus.webHint')}
            </Typography>
          </Box>
          <Button
            variant="outlined"
            endIcon={<OpenInNewRounded />}
            onClick={() => openNetworkSite('campus')}
          >
            {t('connections.campus.webLogin')}
          </Button>
        </Paper>
        {windows && (
          <Paper variant="outlined" sx={{ borderRadius: 2 }}>
            <List>
              <CampusSwitch showLink={false} />
            </List>
          </Paper>
        )}
        <Box sx={{ ...row, px: 0.5 }}>
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ flex: '1 1 230px' }}
          >
            {t('connections.campus.access')}
          </Typography>
          <Button
            size="small"
            endIcon={<OpenInNewRounded />}
            onClick={() => openNetworkSite('guide')}
          >
            {t('connections.campus.guide')}
          </Button>
        </Box>
      </Stack>
    </BasePage>
  )
}
