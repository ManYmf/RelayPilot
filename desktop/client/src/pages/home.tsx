import {
  DnsOutlined,
  HelpOutlineRounded,
  HistoryEduOutlined,
  RouterOutlined,
  SettingsOutlined,
  SpeedOutlined,
} from '@mui/icons-material'
import {
  Box,
  ToggleButton,
  ToggleButtonGroup,
  IconButton,
  Skeleton,
  Tooltip,
} from '@mui/material'
import { useLockFn } from 'ahooks'
import { Suspense, lazy, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { BasePage } from '@/components/base'
import { CampusSplitPanel } from '@/components/center/campus-split'
import { NetworkPath } from '@/components/center/network-path'
import { ClashModeCard } from '@/components/home/clash-mode-card'
import { CurrentProxyCard } from '@/components/home/current-proxy-card'
import { EnhancedCard } from '@/components/home/enhanced-card'
import { EnhancedTrafficStats } from '@/components/home/enhanced-traffic-stats'
import { HealthCard } from '@/components/home/health-card'
import { HomeLayoutEditor } from '@/components/home/home-layout-editor'
import { HomeProfileCard } from '@/components/home/home-profile-card'
import { ProxyTunCard } from '@/components/home/proxy-tun-card'
import { RelayOverview } from '@/components/home/relay-overview'
import { RelaySwitchHistory } from '@/components/home/relay-switch-history'
import { WorkspaceCard } from '@/components/home/workspace-card'
import { useProfiles } from '@/hooks/use-profiles'
import { useVerge } from '@/hooks/use-verge'
import { entry_lightweight_mode } from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { showNotice } from '@/services/notice-service'
import {
  homeLayout,
  type ModuleId,
  saveHomeLayout,
  visibleModules,
} from '@/utils/home-layout'
import { openExternalUrl } from '@/utils/open-external-url'

const preloadTestCard = () =>
  import('@/components/home/test-card').then((module) => ({
    default: module.TestCard,
  }))
const preloadIpInfoCard = () =>
  import('@/components/home/ip-info-card').then((module) => ({
    default: module.IpInfoCard,
  }))
const preloadClashInfoCard = () =>
  import('@/components/home/clash-info-card').then((module) => ({
    default: module.ClashInfoCard,
  }))
const preloadSystemInfoCard = () =>
  import('@/components/home/system-info-card').then((module) => ({
    default: module.SystemInfoCard,
  }))

const LazyTestCard = lazy(preloadTestCard)
const LazyIpInfoCard = lazy(preloadIpInfoCard)
const LazyClashInfoCard = lazy(preloadClashInfoCard)
const LazySystemInfoCard = lazy(preloadSystemInfoCard)

const HomePage = () => {
  const { t } = useTranslation()
  const { verge, patchVerge } = useVerge()
  const { current, mutateProfiles } = useProfiles()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const homeCards = homeLayout(verge?.home_cards)
  const toggleMode = useLockFn(async () => {
    try {
      await patchVerge({
        home_cards: saveHomeLayout(verge?.home_cards, {
          ...homeCards,
          compact: !homeCards.compact,
        }),
      })
    } catch (error) {
      showNotice.error(error)
    }
  })

  const toGithubDoc = useLockFn(() =>
    openExternalUrl('https://clash-verge-rev.github.io/index.html').catch(
      showNotice.error,
    ),
  )

  const content: Record<ModuleId, React.ReactNode> = {
    workspace: <WorkspaceCard />,
    health: <HealthCard />,
    network: <NetworkSettingsCard />,
    mode: <ClashModeEnhancedCard />,
    proxy: <CurrentProxyCard />,
    profile: (
      <HomeProfileCard current={current} onProfileUpdated={mutateProfiles} />
    ),
    traffic: (
      <EnhancedCard
        title={t('home.page.cards.trafficStats')}
        icon={<SpeedOutlined />}
        iconColor="secondary"
      >
        <EnhancedTrafficStats />
      </EnhancedCard>
    ),
    history: <RelaySwitchHistory />,
    test: <LazyTestCard />,
    ip: <LazyIpInfoCard />,
    clashinfo: <LazyClashInfoCard />,
    systeminfo: <LazySystemInfoCard />,
  }
  return (
    <BasePage
      title={t('layout.components.navigation.tabs.home')}
      contentStyle={{
        padding: '4px 8px 18px',
        containerType: 'inline-size',
        boxSizing: 'border-box',
      }}
      header={
        <Box sx={{ display: 'flex', alignItems: 'center' }}>
          <ToggleButtonGroup
            exclusive
            size="small"
            value={homeCards.compact ? 'compact' : 'pro'}
            sx={{
              mr: 1,
              '& button': {
                py: 0.4,
                px: 1.25,
                textTransform: 'none',
                fontSize: 12,
              },
            }}
            onChange={(_, value) => {
              if (value) void toggleMode()
            }}
            aria-label={t('center.home.mode')}
          >
            <ToggleButton value="compact">{t('center.compact')}</ToggleButton>
            <ToggleButton value="pro">{t('center.pro')}</ToggleButton>
          </ToggleButtonGroup>
          <Tooltip title={t('home.page.tooltips.lightweightMode')} arrow>
            <IconButton
              onClick={async () =>
                await mutate(() => entry_lightweight_mode(), {
                  id: 'entry-lightweight-mode',
                  errorNotice: false,
                })
              }
              size="small"
              color="inherit"
            >
              <HistoryEduOutlined />
            </IconButton>
          </Tooltip>
          <Tooltip title={t('home.page.tooltips.manual')} arrow>
            <IconButton onClick={toGithubDoc} size="small" color="inherit">
              <HelpOutlineRounded />
            </IconButton>
          </Tooltip>
          <Tooltip title={t('home.page.tooltips.settings')} arrow>
            <IconButton
              onClick={() => setSettingsOpen(true)}
              aria-label={t('center.home.layout')}
              size="small"
              color="inherit"
            >
              <SettingsOutlined />
            </IconButton>
          </Tooltip>
        </Box>
      }
    >
      <RelayOverview
        pinCampus={!!homeCards.pinCampus}
        pinMesh={!!homeCards.pinMesh}
      />
      <Box sx={{ mb: 1.5 }}>
        {homeCards.pinCampus && <CampusSplitPanel compact />}
        <NetworkPath />
      </Box>
      <Box
        sx={{
          display: 'grid',
          gap: 1.5,
          gridTemplateColumns: 'repeat(2,minmax(0,1fr))',
        }}
      >
        {visibleModules(homeCards).map((id) => (
          <Box
            key={id}
            sx={{
              minWidth: 0,
              gridColumn: homeCards.wide.includes(id) ? '1 / -1' : 'auto',
              '@container (max-width:640px)': { gridColumn: '1 / -1' },
              '& > .MuiPaper-root': { height: '100%', boxSizing: 'border-box' },
            }}
          >
            <Suspense fallback={<Skeleton height={144} variant="rounded" />}>
              {content[id]}
            </Suspense>
          </Box>
        ))}
      </Box>
      {homeCards.compact && homeCards.history && (
        <Box sx={{ mt: 1.5 }}>
          <RelaySwitchHistory />
        </Box>
      )}
      {settingsOpen && (
        <HomeLayoutEditor
          initial={homeCards}
          close={() => setSettingsOpen(false)}
        />
      )}
    </BasePage>
  )
}

// 增强版网络设置卡片组件
const NetworkSettingsCard = () => {
  const { t } = useTranslation()
  return (
    <EnhancedCard
      title={t('home.page.cards.networkSettings')}
      icon={<DnsOutlined />}
      iconColor="primary"
      action={null}
    >
      <ProxyTunCard />
    </EnhancedCard>
  )
}

// 增强版 Clash 模式卡片组件
const ClashModeEnhancedCard = () => {
  const { t } = useTranslation()
  return (
    <EnhancedCard
      title={t('home.page.cards.proxyMode')}
      icon={<RouterOutlined />}
      iconColor="info"
      action={null}
    >
      <ClashModeCard />
    </EnhancedCard>
  )
}

export default HomePage
