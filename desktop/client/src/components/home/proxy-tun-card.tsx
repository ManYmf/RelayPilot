import {
  ComputerRounded,
  TroubleshootRounded,
  HelpOutlineRounded,
  SvgIconComponent,
} from '@mui/icons-material'
import {
  Box,
  Typography,
  Stack,
  Paper,
  Tooltip,
  alpha,
  useTheme,
  Fade,
} from '@mui/material'
import { useState, useMemo, memo, FC } from 'react'
import { useTranslation } from 'react-i18next'

import ProxyControlSwitches from '@/components/shared/proxy-control-switches'
import { useSystemProxyState } from '@/hooks/use-system-proxy-state'
import { useTunStatus } from '@/hooks/use-system-state'
import { showNotice } from '@/services/notice-service'

const LOCAL_STORAGE_TAB_KEY = 'clash-verge-proxy-active-tab'

interface TabButtonProps {
  isActive: boolean
  onClick: () => void
  icon: SvgIconComponent
  label: string
  hasIndicator?: boolean
}

// Tab组件
const TabButton: FC<TabButtonProps> = memo(
  ({ isActive, onClick, icon: Icon, label, hasIndicator = false }) => (
    <Paper
      elevation={0}
      onClick={onClick}
      sx={(theme) => {
        const isDark = theme.palette.mode === 'dark'
        const primary = theme.palette.primary.main
        return {
          cursor: 'pointer',
          px: 2,
          py: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 1,
          background: isActive
            ? isDark
              ? `linear-gradient(135deg, ${theme.palette.primary.light} 0%, ${primary} 100%)`
              : `linear-gradient(135deg, ${primary} 0%, ${theme.palette.primary.dark} 100%)`
            : 'var(--rp-surface-card)',
          color: isActive ? theme.palette.primary.contrastText : 'text.primary',
          border: '1px solid',
          borderColor: isActive ? 'transparent' : 'var(--rp-border-subtle)',
          boxShadow: isActive
            ? `0 8px 20px -8px ${alpha(primary, isDark ? 0.65 : 0.52)}, inset 0 1px 0 rgba(255, 255, 255, 0.28)`
            : 'var(--rp-specular-top)',
          borderRadius: 2.25,
          flex: 1,
          maxWidth: 170,
          transition:
            'transform 180ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 200ms ease, border-color 200ms ease',
          position: 'relative',
          '&:hover': {
            transform: 'translateY(-1px)',
            borderColor: isActive ? 'transparent' : alpha(primary, 0.36),
            boxShadow: isActive
              ? `0 10px 24px -8px ${alpha(primary, isDark ? 0.72 : 0.6)}`
              : `0 6px 16px -10px ${alpha(primary, 0.32)}`,
          },
          '&:after': isActive
            ? {
                content: '""',
                position: 'absolute',
                bottom: -9,
                left: '50%',
                width: 2,
                height: 9,
                borderRadius: 999,
                background: `linear-gradient(180deg, ${primary} 0%, ${alpha(primary, 0.25)} 100%)`,
                transform: 'translateX(-50%)',
              }
            : {},
        }
      }}
    >
      <Icon fontSize="small" />
      <Typography variant="body2" sx={{ fontWeight: isActive ? 700 : 500 }}>
        {label}
      </Typography>
      {hasIndicator && (
        <Box
          sx={(theme) => ({
            width: 8,
            height: 8,
            borderRadius: '50%',
            bgcolor: isActive
              ? theme.palette.mode === 'dark'
                ? '#05221d'
                : '#ffffff'
              : 'success.main',
            boxShadow: isActive
              ? 'none'
              : `0 0 8px ${alpha(theme.palette.success.main, 0.75)}`,
            position: 'absolute',
            top: 8,
            right: 8,
          })}
        />
      )}
    </Paper>
  ),
)

interface TabDescriptionProps {
  description: string
  tooltipTitle: string
}

// 描述文本组件
const TabDescription: FC<TabDescriptionProps> = memo(
  ({ description, tooltipTitle }) => (
    <Fade in={true} timeout={200}>
      <Typography
        variant="caption"
        component="div"
        sx={(theme) => ({
          width: '96%',
          textAlign: 'center',
          color: 'text.secondary',
          px: 1.25,
          py: 0.85,
          borderRadius: 2,
          border: `1px solid ${alpha(theme.palette.primary.main, theme.palette.mode === 'dark' ? 0.28 : 0.22)}`,
          backgroundColor: alpha(
            theme.palette.primary.main,
            theme.palette.mode === 'dark' ? 0.08 : 0.045,
          ),
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 0.5,
          wordBreak: 'break-word',
          hyphens: 'auto',
        })}
      >
        {description}
        <Tooltip title={tooltipTitle}>
          <HelpOutlineRounded
            sx={{ fontSize: 14, opacity: 0.7, flexShrink: 0 }}
          />
        </Tooltip>
      </Typography>
    </Fade>
  ),
)

export const ProxyTunCard: FC = () => {
  const { t } = useTranslation()
  const theme = useTheme()
  const [activeTab, setActiveTab] = useState<string>(
    () => localStorage.getItem(LOCAL_STORAGE_TAB_KEY) || 'system',
  )

  const tun = useTunStatus()
  // Display the observed OS state, not the requested configuration.
  const { indicator: systemProxyIndicator } = useSystemProxyState()

  const handleError = (err: unknown) => {
    showNotice.error(err)
  }

  const handleTabChange = (tab: string) => {
    setActiveTab(tab)
    localStorage.setItem(LOCAL_STORAGE_TAB_KEY, tab)
  }

  const tabDescription = useMemo(() => {
    if (activeTab === 'system') {
      return {
        text: systemProxyIndicator
          ? t('home.components.proxyTun.status.systemProxyEnabled')
          : t('home.components.proxyTun.status.systemProxyDisabled'),
        tooltip: t('home.components.proxyTun.tooltips.systemProxy'),
      }
    } else {
      return {
        text: `TUN · ${t(`home.relay.tun.${tun}`)}`,
        tooltip: t('home.components.proxyTun.tooltips.tunMode'),
      }
    }
  }, [activeTab, systemProxyIndicator, tun, t])

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', width: '100%' }}>
      <Stack
        direction="row"
        spacing={1}
        sx={{
          display: 'flex',
          justifyContent: 'center',
          position: 'relative',
          zIndex: 2,
        }}
      >
        <TabButton
          isActive={activeTab === 'system'}
          onClick={() => handleTabChange('system')}
          icon={ComputerRounded}
          label={t('settings.sections.system.toggles.systemProxy')}
          hasIndicator={systemProxyIndicator}
        />
        <TabButton
          isActive={activeTab === 'tun'}
          onClick={() => handleTabChange('tun')}
          icon={TroubleshootRounded}
          label={t('settings.sections.system.toggles.tunMode')}
          hasIndicator={tun === 'enabled'}
        />
      </Stack>

      <Box
        sx={{
          width: '100%',
          my: 1,
          position: 'relative',
          display: 'flex',
          justifyContent: 'center',
          overflow: 'visible',
        }}
      >
        <TabDescription
          description={tabDescription.text}
          tooltipTitle={tabDescription.tooltip}
        />
      </Box>

      <Box
        sx={{
          mt: 0,
          p: 1,
          bgcolor: alpha(theme.palette.primary.main, 0.04),
          borderRadius: 2,
        }}
      >
        <ProxyControlSwitches
          onError={handleError}
          label={
            activeTab === 'system'
              ? t('settings.sections.system.toggles.systemProxy')
              : t('settings.sections.system.toggles.tunMode')
          }
          noRightPadding={true}
        />
      </Box>
    </Box>
  )
}
