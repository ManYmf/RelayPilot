import { Box, FormControlLabel, Tab, Tabs } from '@mui/material'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  BaseEmpty,
  BasePage,
  BaseSearchBox,
  Switch,
  VirtualList,
  type VirtualListHandle,
} from '@/components/base'
import { ScrollTopButton } from '@/components/layout/scroll-top-button'
import { ProfileTunScopePanel } from '@/components/rule/profile-tun-scope'
import { ProviderButton } from '@/components/rule/provider-button'
import RuleItem from '@/components/rule/rule-item'
import { VisualRoutes } from '@/components/rule/visual-routes'
import { useNetworkCopy } from '@/hooks/use-network-copy'
import { useVerge } from '@/hooks/use-verge'
import { useVisibility } from '@/hooks/use-visibility'
import { useAppRefreshers, useRulesData } from '@/providers/app-data-context'
import { showNotice } from '@/services/notice-service'

const RulesPage = () => {
  const { t } = useTranslation()
  const copy = useNetworkCopy()
  const [tab, setTab] = useState(0)
  const { rules = [] } = useRulesData()
  const { refreshRules, refreshRuleProviders } = useAppRefreshers()
  const { verge, patchVerge } = useVerge()
  const [savingFilter, setSavingFilter] = useState(false)
  const [match, setMatch] = useState(() => (_: string) => true)
  const virtuosoRef = useRef<VirtualListHandle>(null)
  const [showScrollTop, setShowScrollTop] = useState(false)
  const pageVisible = useVisibility()

  // 在组件挂载时和页面获得焦点时刷新规则数据
  useEffect(() => {
    if (pageVisible && tab === 1) {
      refreshRules()
      refreshRuleProviders()
    }
  }, [refreshRules, refreshRuleProviders, pageVisible, tab])

  const filteredRules = useMemo(() => {
    const rulesWithLineNo = rules.map((item, index) => ({
      ...item,
      // UI-only derived data; keep app context/SWR data immutable
      lineNo: index + 1,
    }))

    return rulesWithLineNo.filter((item) => match(item.payload ?? ''))
  }, [rules, match])

  const handleScroll = useCallback((e: Event) => {
    setShowScrollTop((e.target as HTMLElement).scrollTop > 100)
  }, [])

  const scrollToTop = () => {
    virtuosoRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const regionFilters = [
    ['relay_exclude_hong_kong', t('rules.page.excludeHongKong')],
    ['relay_exclude_macau', t('rules.page.excludeMacau')],
  ] as const

  return (
    <BasePage
      full
      title={t('layout.components.navigation.tabs.rules')}
      contentStyle={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'auto',
      }}
      header={tab === 1 ? <ProviderButton /> : undefined}
    >
      <Tabs
        value={tab}
        onChange={(_, v) => setTab(v)}
        sx={{ mx: 1.25, flexShrink: 0 }}
      >
        <Tab label={t('center.routing.custom')} />
        <Tab label={t('center.routing.runtime')} />
        <Tab label={copy('TUN 接管范围', 'TUN scope')} />
      </Tabs>
      <Box
        sx={{
          display: tab === 0 ? 'block' : 'none',
          px: 1.25,
          py: 1.5,
          overflowY: 'auto',
          flex: 1,
        }}
      >
        <VisualRoutes />
      </Box>
      {tab === 2 && (
        <Box sx={{ p: 1.5, overflowY: 'auto' }}>
          <ProfileTunScopePanel />
        </Box>
      )}
      {tab === 1 && (
        <>
          <Box
            sx={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 1,
              mx: '10px',
              pt: 1,
            }}
          >
            {regionFilters.map(([setting, label]) => (
              <FormControlLabel
                key={setting}
                label={label}
                sx={{ m: 0, gap: 1 }}
                control={
                  <Switch
                    checked={verge?.[setting] ?? false}
                    disabled={!verge || savingFilter}
                    onChange={async (_, enabled) => {
                      setSavingFilter(true)
                      try {
                        await patchVerge({ [setting]: enabled })
                      } catch (error) {
                        showNotice.error(error)
                      } finally {
                        setSavingFilter(false)
                      }
                    }}
                  />
                }
              />
            ))}
          </Box>
          <Box
            sx={{
              pt: 1,
              mb: 0.5,
              mx: '10px',
              height: '36px',
              display: 'flex',
              alignItems: 'center',
            }}
          >
            <BaseSearchBox onSearch={(match) => setMatch(() => match)} />
          </Box>

          {filteredRules && filteredRules.length > 0 ? (
            <>
              <VirtualList
                ref={virtuosoRef}
                count={filteredRules.length}
                estimateSize={40}
                renderItem={(i) => <RuleItem value={filteredRules[i]} />}
                style={{ flex: 1 }}
                onScroll={handleScroll}
              />
              <ScrollTopButton onClick={scrollToTop} show={showScrollTop} />
            </>
          ) : (
            <BaseEmpty />
          )}
        </>
      )}
    </BasePage>
  )
}

export default RulesPage
