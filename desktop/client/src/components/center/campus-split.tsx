import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useNavigate } from 'react-router'

import { Panel } from '@/components/center/panel'
import { useNetworkCopy } from '@/hooks/use-network-copy'
import { useProfiles } from '@/hooks/use-profiles'
import { useVisibility } from '@/hooks/use-visibility'
import type { SplitAction } from '@/services/bindings'
import { controlCampusSplit, getCampusSplit } from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { useQuery } from '@/services/query-client'
import { expireDiagnosis } from '@/store/diagnostics'
import getSystem from '@/utils/get-system'

export function CampusSplitPanel({ compact = false }: { compact?: boolean }) {
  const { current } = useProfiles()
  const visible = useVisibility()
  const navigate = useNavigate()
  const copy = useNetworkCopy()
  const [pending, setPending] = useState(false)
  const [confirm, setConfirm] = useState<string>()
  const [failed, setFailed] = useState(false)
  const profile = current?.uid
  const { data, error, refetch } = useQuery({
    queryKey: ['campus-split', profile],
    queryFn: getCampusSplit,
    enabled: visible && !!profile && getSystem() === 'windows',
    refetchInterval: compact ? 20000 : 10000,
    refetchOnWindowFocus: true,
    retry: 1,
  })
  if (!data?.state || error)
    return compact ? null : (
      <Alert severity="info">
        {copy(
          '正在等待校园分流状态。请确认已启用订阅。',
          'Waiting for a profile and campus split status.',
        )}
      </Alert>
    )
  const labels = {
    missing: copy('未检测到守护程序', 'No guard detected'),
    otherProfile: copy('未绑定当前订阅', 'Not bound to this profile'),
    active: copy('自动检测中', 'Monitoring'),
    stale: copy('状态已过期', 'Status expired'),
    idle: copy('等待匹配的订阅与内核', 'Waiting for matching profile and core'),
    starting: copy('启动中', 'Starting'),
    paused: copy('已暂停', 'Paused'),
    retry: copy('正在重试', 'Retrying'),
  }
  const active = data.state === 'active'
  const paused = data.state === 'paused'
  const issues =
    (data.unresolved ?? 0) +
    (data.windows_unresolved ?? 0) +
    (data.campus_unresolved ?? 0)
  const title = copy('校园自动分流', 'Campus split routing')
  if (compact) {
    if (data.state === 'missing' || data.state === 'otherProfile') return null
    return (
      <Button
        size="small"
        color={issues ? 'warning' : 'primary'}
        onClick={() => navigate('/campus')}
        sx={{ textTransform: 'none', whiteSpace: 'normal' }}
      >
        {title} · {labels[data.state]}
        {active &&
          ' · ' +
            copy('备用解析 ', 'Overrides ') +
            data.providers +
            ' · ' +
            copy('待处理 ', 'Pending ') +
            issues}
      </Button>
    )
  }
  const execute = async (action: SplitAction) => {
    if (!profile || pending || (action === 'fixed' && profile !== confirm))
      return
    setConfirm(undefined)
    setFailed(false)
    setPending(true)
    try {
      await mutate(() => controlCampusSplit(profile, action), {
        id: 'relaypilot-controls',
        errorNotice: false,
      })
    } catch {
      setFailed(true)
    } finally {
      expireDiagnosis()
      setPending(false)
      void refetch()
    }
  }
  const metrics = [
    [copy('校园路由', 'Campus routes'), data.routes],
    [copy('观察域名', 'Monitored hosts'), data.monitored],
    [copy('备用解析', 'DNS overrides'), data.providers],
    [copy('待处理', 'Unresolved checks'), issues],
  ]
  return (
    <Panel
      title={title}
      action={
        <Button size="small" disabled={pending} onClick={() => void refetch()}>
          {copy('刷新', 'Refresh')}
        </Button>
      }
    >
      <Stack spacing={1.25}>
        <Typography variant="body2" aria-live="polite">
          {labels[data.state]}
          {!!data.observed &&
            ' · ' + new Date(data.observed * 1000).toLocaleTimeString()}
          {active &&
            !data.campus_online &&
            copy(' · 等待隧道上线', ' · Waiting for tunnel')}
        </Typography>
        {active && (
          <>
            <Box
              sx={{
                display: 'grid',
                gap: 1,
                gridTemplateColumns: 'repeat(auto-fit,minmax(110px,1fr))',
              }}
            >
              {metrics.map(([label, value]) => (
                <Box
                  key={label}
                  sx={{
                    py: 1.25,
                    px: 1.5,
                    bgcolor: 'action.hover',
                    borderRadius: 2,
                  }}
                >
                  <Typography variant="caption" color="text.secondary">
                    {label}
                  </Typography>
                  <Typography
                    variant="h6"
                    sx={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    {value}
                  </Typography>
                </Box>
              ))}
            </Box>
            <Typography color="text.secondary" variant="body2">
              {copy('本轮切换', 'Switches')} {data.counters?.switches ?? 0} ·{' '}
              {copy('恢复默认', 'Recoveries')} {data.counters?.recoveries ?? 0}{' '}
              · {copy('已回撤', 'Rollbacks')}{' '}
              {data.counters?.failed_switches ?? 0}
            </Typography>
            {(data.pending || (data.campus_pending ?? 0) > 0) && (
              <Alert severity="info">
                {copy(
                  '正在等待路由稳定或复核校园域名。',
                  'Waiting for stable routes or rechecking campus domains.',
                )}
              </Alert>
            )}
            {!data.logs_available && (
              <Alert severity="warning">
                {copy(
                  '部分校园客户端日志不可用，检测依据可能不完整。',
                  'Some VPN logs are unavailable.',
                )}
              </Alert>
            )}
          </>
        )}
        {failed && (
          <Alert severity="warning">
            {copy(
              '未确认操作结果，请刷新核对。',
              'Change unverified. Refresh to check status.',
            )}
          </Alert>
        )}
        {!data.controllable && active && (
          <Alert severity="info">
            {copy(
              '现有守护程序仅支持查看。升级到配套的第二版守护程序后可在此控制。',
              'Legacy guard detected. Controls require the v2 guard.',
            )}
          </Alert>
        )}
        {data.controllable && (
          <Stack direction="row" sx={{ gap: 1, flexWrap: 'wrap' }}>
            <Button
              variant="outlined"
              disabled={pending}
              onClick={() => void execute(paused ? 'resume' : 'pause')}
            >
              {pending
                ? copy('正在等待确认', 'Awaiting confirmation')
                : paused
                  ? copy('恢复自动调整', 'Resume')
                  : copy('暂停自动调整', 'Pause')}
            </Button>
            {active && (
              <Button
                disabled={pending}
                onClick={() => setConfirm(profile ?? undefined)}
              >
                {copy('切回固定解析', 'Restore fixed DNS')}
              </Button>
            )}
          </Stack>
        )}
        <Dialog
          open={
            !!confirm && confirm === profile && !!data.controllable && active
          }
          onClose={() => setConfirm(undefined)}
        >
          <DialogTitle>
            {copy('切回固定解析？', 'Restore fixed DNS?')}
          </DialogTitle>
          <DialogContent>
            {copy(
              '暂停自动调整，并清空备用 DNS 域名列表。会刷新解析缓存，保留校园与国内分流规则、节点、订阅和 TUN 设置。',
              'Pause automatic changes and clear DNS overrides. Resolver caches will refresh. Traffic rules, nodes, profiles and TUN settings stay intact.',
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setConfirm(undefined)}>
              {copy('取消', 'Cancel')}
            </Button>
            <Button onClick={() => void execute('fixed')}>
              {copy('确认恢复', 'Restore')}
            </Button>
          </DialogActions>
        </Dialog>
      </Stack>
    </Panel>
  )
}
