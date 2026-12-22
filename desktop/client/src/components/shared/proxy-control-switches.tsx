import {
  DeleteForeverRounded,
  PauseCircleOutlineRounded,
  PlayCircleOutlineRounded,
  SettingsRounded,
  WarningRounded,
} from '@mui/icons-material'
import { Box, Typography, alpha, useTheme } from '@mui/material'
import { useLockFn } from 'ahooks'
import { useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { type DialogRef, Switch, TooltipIcon } from '@/components/base'
import { SysproxyViewer } from '@/components/setting/mods/sysproxy-viewer'
import { TunViewer } from '@/components/setting/mods/tun-viewer'
import { useNetworkCopy } from '@/hooks/use-network-copy'
import { useServiceUninstaller } from '@/hooks/use-service-uninstaller'
import { useSystemProxyState } from '@/hooks/use-system-proxy-state'
import { useSystemState } from '@/hooks/use-system-state'
import { showNotice } from '@/services/notice-service'

interface ProxySwitchProps {
  control?: 'system' | 'tun'
  onError?: (err: Error) => void
  noRightPadding?: boolean
}

interface SwitchRowProps {
  label: string
  active: boolean
  disabled?: boolean
  infoTitle: string
  onInfoClick?: () => void
  extraIcons?: React.ReactNode
  onToggle: (value: boolean) => Promise<void>
  onError?: (err: Error) => void
  status?: string
  highlight?: boolean
}

const SwitchRow = ({
  label,
  active,
  disabled,
  infoTitle,
  onInfoClick,
  extraIcons,
  onToggle,
  onError,
  status,
  highlight,
}: SwitchRowProps) => {
  const theme = useTheme()
  const handleChange = (_: React.ChangeEvent, value: boolean) => {
    void onToggle(value).catch((error) => {
      if (onError) onError(error)
      else showNotice.error(error)
    })
  }

  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        p: 1,
        pr: 2,
        borderRadius: 1.5,
        bgcolor: highlight
          ? alpha(theme.palette.success.main, 0.07)
          : 'transparent',
        transition: 'background-color 0.3s',
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center' }}>
        {highlight ? (
          <PlayCircleOutlineRounded sx={{ color: 'success.main', mr: 1 }} />
        ) : (
          <PauseCircleOutlineRounded sx={{ color: 'text.disabled', mr: 1 }} />
        )}
        <Box>
          <Typography
            variant="subtitle1"
            sx={{ fontWeight: 500, fontSize: '15px' }}
          >
            {label}
          </Typography>
          {status && (
            <Typography variant="caption" color="text.secondary">
              {status}
            </Typography>
          )}
        </Box>
        <TooltipIcon
          title={infoTitle}
          icon={SettingsRounded}
          onClick={onInfoClick}
          sx={{ ml: 1 }}
        />
        {extraIcons}
      </Box>

      <Switch
        edge="end"
        disabled={disabled}
        checked={active}
        onChange={handleChange}
      />
    </Box>
  )
}

const ProxyControlSwitches = ({
  control,
  onError,
  noRightPadding = false,
}: ProxySwitchProps) => {
  const { t } = useTranslation()
  const copy = useNetworkCopy()
  const { uninstallServiceAndStartSidecar } = useServiceUninstaller()
  const {
    owner,
    indicator,
    proxyDisabled,
    toggleSystemProxy,
    tunEnabled,
    tunStatus,
    tunDisabled,
    toggleTunMode,
    scopeOff,
    pending,
  } = useSystemProxyState()
  const { runState, isTunModeAvailable } = useSystemState()
  // Offer to uninstall only a service that is actually there and working.
  const isServiceInstallReady = runState.serviceUsable

  const sysproxyRef = useRef<DialogRef>(null)
  const tunRef = useRef<DialogRef>(null)

  const onUninstallService = useLockFn(async () => {
    try {
      await uninstallServiceAndStartSidecar()
    } catch (err) {
      showNotice.error(err)
    }
  })

  return (
    <Box sx={{ width: '100%', pr: noRightPadding ? 1 : 2 }}>
      {control !== 'tun' && (
        <SwitchRow
          label={t('settings.sections.proxyControl.fields.systemProxy')}
          active={indicator}
          disabled={proxyDisabled}
          status={
            pending
              ? t('home.relay.working')
              : indicator && runState.mode === 'NotRunning'
                ? t('center.home.down')
                : t(`home.relay.owner.${owner ?? 'checking'}`)
          }
          infoTitle={t('settings.sections.proxyControl.tooltips.systemProxy')}
          onInfoClick={() => sysproxyRef.current?.open()}
          onToggle={toggleSystemProxy}
          onError={onError}
          highlight={indicator && runState.mode !== 'NotRunning'}
        />
      )}

      {control !== 'system' && (
        <SwitchRow
          label={t('settings.sections.proxyControl.fields.tunMode')}
          active={tunEnabled}
          disabled={tunDisabled}
          status={
            pending
              ? t('home.relay.working')
              : scopeOff
                ? copy('当前订阅已禁用 TUN', 'TUN is off for this profile')
                : t(`home.relay.tun.${tunStatus}`)
          }
          infoTitle={t('settings.sections.proxyControl.tooltips.tunMode')}
          onInfoClick={() => tunRef.current?.open()}
          onToggle={toggleTunMode}
          onError={onError}
          highlight={tunStatus === 'enabled'}
          extraIcons={
            <>
              {!isTunModeAvailable && (
                <TooltipIcon
                  title={t(
                    'settings.sections.proxyControl.tooltips.tunUnavailable',
                  )}
                  icon={WarningRounded}
                  sx={{ color: 'warning.main', ml: 1 }}
                />
              )}
              {isServiceInstallReady && (
                <TooltipIcon
                  title={t(
                    'settings.sections.proxyControl.actions.uninstallService',
                  )}
                  icon={DeleteForeverRounded}
                  color="secondary"
                  onClick={onUninstallService}
                  sx={{ ml: 1 }}
                />
              )}
            </>
          }
        />
      )}

      {control !== 'tun' && <SysproxyViewer ref={sysproxyRef} />}
      {control !== 'system' && <TunViewer ref={tunRef} />}
    </Box>
  )
}

export default ProxyControlSwitches
