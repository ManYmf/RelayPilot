import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  LinearProgress,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { Panel } from '@/components/center/panel'
import { useRuntimeConfig } from '@/hooks/use-clash'
import { useNetworkCopy } from '@/hooks/use-network-copy'
import { useProfiles } from '@/hooks/use-profiles'
import { useVerge } from '@/hooks/use-verge'
import type { ProfileTunScope } from '@/services/bindings'
import { showNotice } from '@/services/notice-service'
import { applyTunScope } from '@/services/profile-tun-scope'
import {
  dnsRoutes,
  invalidTunRoute,
  mayExpandTun,
  profileTunScope,
  sameTunScope,
  splitTunRoutes,
  tunScopeLabel,
} from '@/utils/profile-tun-scope'

const modes = ['inherit', 'off', 'dns', 'custom', 'global'] as const

function RuntimeRoutes() {
  const copy = useNetworkCopy()
  const { data } = useRuntimeConfig()
  const tun = data?.tun
  if (!tun?.enable) return null
  const routes = [
    tun['route-address'],
    tun['inet4-route-address'],
    tun['inet6-route-address'],
  ].flatMap((list) => (Array.isArray(list) ? list : []))
  const summary =
    tun['auto-route'] === false
      ? copy('手动路由', 'Manual routes')
      : routes.length
        ? routes.join(' · ')
        : copy('默认路由', 'Default routes')
  return (
    <Typography
      variant="body2"
      color="text.secondary"
      sx={{ overflowWrap: 'anywhere' }}
    >
      {copy('内核配置', 'Core configuration')} · {summary}
    </Typography>
  )
}

export function ProfileTunScopePanel() {
  const copy = useNetworkCopy()
  const navigate = useNavigate()
  const { current, profiles, error } = useProfiles()
  const { verge } = useVerge()
  if (error && !profiles)
    return (
      <Alert severity="error">
        {copy('无法读取订阅。', 'Could not load profiles.')}
      </Alert>
    )
  if (!profiles || !verge) return <LinearProgress />
  if (!current?.uid)
    return (
      <Alert
        severity="info"
        action={
          <Button size="small" onClick={() => navigate('/profile')}>
            {copy('查看订阅', 'Profiles')}
          </Button>
        }
      >
        {copy(
          '请先选择一个订阅，再设置它的 TUN 接管范围。',
          'Select a profile to set its TUN coverage.',
        )}
      </Alert>
    )
  const saved = profileTunScope(verge, current.uid)
  return (
    <Panel
      title={copy('TUN 接管范围', 'TUN coverage')}
      action={
        <ScopeEditor
          key={current.uid}
          uid={current.uid}
          name={current.name ?? ''}
          saved={saved}
          master={!!verge.enable_tun_mode}
        />
      }
    >
      <Stack spacing={0.5}>
        <Typography variant="body2">
          {current.name} · <strong>{tunScopeLabel(saved.mode, copy)}</strong>
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {verge.enable_tun_mode
            ? copy(
                '总开关已开。每个订阅单独设置范围，系统代理独立工作。',
                'The master switch is on. Each profile has its own coverage. The system proxy works independently.',
              )
            : saved.mode === 'inherit' || saved.mode === 'global'
              ? copy(
                  '总开关已关。订阅或脚本单独创建的 TUN 网卡仍可能生效。',
                  'The master switch is off. Separate TUN interfaces created by the profile or scripts may still apply.',
                )
              : copy(
                  '总开关已关。此范围会保留，开启 TUN 后才生效。',
                  'The master switch is off. Your saved coverage takes effect when TUN is on.',
                )}
        </Typography>
        {verge.enable_tun_mode && <RuntimeRoutes />}
      </Stack>
    </Panel>
  )
}

function ScopeEditor({
  uid,
  name,
  saved,
  master,
}: {
  uid: string
  name: string
  saved: ProfileTunScope
  master: boolean
}) {
  const copy = useNetworkCopy()
  const { t } = useTranslation()
  const [base, setBase] = useState<ProfileTunScope>()
  const [mode, setMode] = useState(saved.mode)
  const [text, setText] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const routes = splitTunRoutes(text)
  const draft: ProfileTunScope = mode === 'custom' ? { mode, routes } : { mode }
  const invalid =
    mode === 'custom' &&
    (routes.length < 1 || routes.length > 128 || !!invalidTunRoute(routes))
  const stale = !!base && !sameTunScope(base, saved)
  const expands = mayExpandTun(saved, draft)
  const disabled =
    saving ||
    stale ||
    invalid ||
    sameTunScope(draft, saved) ||
    (expands && !confirmed)
  const open = () => {
    setMode(saved.mode)
    setText(saved.mode === 'custom' ? saved.routes.join('\n') : '')
    setConfirmed(false)
    setFailed(false)
    setBase(saved)
  }
  const save = async () => {
    if (!base || disabled) return
    setSaving(true)
    setFailed(false)
    try {
      await applyTunScope(uid, base, draft)
      setBase(undefined)
      showNotice.success('center.done')
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  return (
    <>
      <Button size="small" variant="outlined" onClick={open}>
        {copy('设置范围', 'Edit coverage')}
      </Button>
      <Dialog
        open={!!base}
        fullWidth
        maxWidth="sm"
        onClose={saving ? undefined : () => setBase(undefined)}
      >
        <DialogTitle>
          {copy('TUN 接管范围', 'TUN coverage')} · {name}
        </DialogTitle>
        <DialogContent>
          <Stack spacing={1.5} sx={{ pt: 1 }}>
            <TextField
              select
              size="small"
              label={copy('仅此订阅', 'This profile only')}
              disabled={saving || stale}
              value={mode}
              onChange={(event) => {
                setMode(event.target.value as ProfileTunScope['mode'])
                setConfirmed(false)
              }}
            >
              {modes.map((item) => (
                <MenuItem key={item} value={item}>
                  {tunScopeLabel(item, copy)}
                </MenuItem>
              ))}
            </TextField>
            <Typography variant="body2">
              {mode === 'inherit' &&
                copy(
                  '订阅、脚本和全局 TUN 设置共同决定路由。订阅或脚本可创建独立 TUN 网卡，即使总开关关闭也可能改变默认路由。',
                  'The profile, scripts and global TUN settings determine the routes. Independent TUN interfaces in the profile or scripts can change default routes even with the master switch off.',
                )}
              {mode === 'off' &&
                copy(
                  '即使总开关开启，此订阅也不启用 TUN。系统代理不受影响。',
                  'This profile keeps TUN off even when the master switch is on. The system proxy is unaffected.',
                )}
              {(mode === 'dns' || mode === 'custom') &&
                copy(
                  'RelayPilotDNS 使用真实 IP 解析（redir-host），保留 Windows 默认路由。DNS 端点为 ',
                  'RelayPilotDNS uses real IP answers (redir-host) and keeps Windows default routes. DNS endpoints are ',
                )}
              {(mode === 'dns' || mode === 'custom') && dnsRoutes.join(' · ')}
              {mode === 'global' &&
                copy(
                  'TUN 接管默认路由，保留绕行地址和虚拟内网保护。流量出口仍由代理模式和分流规则决定。',
                  'TUN takes the default routes and keeps exclusions and mesh protection. Proxy mode and rules still determine the outbound path.',
                )}
            </Typography>
            {mode === 'custom' && (
              <TextField
                multiline
                minRows={3}
                maxRows={7}
                spellCheck={false}
                label={copy('额外接管的地址段', 'Additional networks')}
                placeholder={'192.0.2.0/24\n2001:db8::/48'}
                value={text}
                error={invalid && !!text.trim()}
                disabled={saving || stale}
                helperText={copy(
                  '每行一个 IPv4 或 IPv6 网络地址，可填 1–128 个 CIDR。请勿重复填写、使用 /0 或包含主机位。',
                  'Enter 1–128 IPv4 or IPv6 networks in CIDR notation, one per line. Exclude duplicates, /0 and addresses with host bits set.',
                )}
                onChange={(event) => {
                  setText(event.target.value)
                  setConfirmed(false)
                }}
              />
            )}
            {!master && (
              <Alert severity="info">
                {copy(
                  '保存后总开关仍然关闭。',
                  'Saving keeps the master switch off.',
                )}
              </Alert>
            )}
            {expands && !invalid && !stale && (
              <Alert severity="warning">
                {copy(
                  '开启 TUN 时，新的范围可能接管更多流量，影响校园 VPN 和其他应用。',
                  'With TUN on, the new settings may route more traffic through TUN and affect your campus VPN and other apps.',
                )}
                <FormControlLabel
                  sx={{ display: 'flex' }}
                  label={copy('确认变更接管范围', 'Confirm coverage change')}
                  control={
                    <Checkbox
                      size="small"
                      checked={confirmed}
                      disabled={saving}
                      onChange={(_, checked) => setConfirmed(checked)}
                    />
                  }
                />
              </Alert>
            )}
            {stale && (
              <Alert severity="warning">
                {copy(
                  '范围已在其他位置修改，请重新打开。',
                  'Coverage changed elsewhere. Reopen this editor.',
                )}
              </Alert>
            )}
            {failed && (
              <Alert severity="error">
                {copy(
                  '未能确认保存，请核对当前订阅和内核配置后重试。',
                  'Could not confirm the change. Check the current profile and core configuration, then retry.',
                )}
              </Alert>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={saving} onClick={() => setBase(undefined)}>
            {t('center.cancel')}
          </Button>
          <Button variant="contained" disabled={disabled} onClick={save}>
            {t('shared.actions.save')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
