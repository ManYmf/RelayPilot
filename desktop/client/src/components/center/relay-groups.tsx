import { AddRounded, LockOpenRounded, LockRounded } from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  ButtonBase,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  MenuItem,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useNetworkCopy } from '@/hooks/use-network-copy'
import { useProxiesData } from '@/providers/app-data-context'
import type {
  LineStrategy,
  RelayGroupPolicy,
  RelayGroupStatus,
  RelayMonitorStatus,
} from '@/services/bindings'
import { errorDetail } from '@/services/notice-service'
import { saveRelayGroup } from '@/services/relay-groups'
import { eligibleRelayNodes } from '@/utils/relay-group-route'
import { defaultWeights, strategies, strategyId } from '@/utils/scene-plan'

import { LineWeights } from './line-weights'

const maxExtraGroups = 4

interface Editor {
  adding: boolean
  group: string
  strategy: LineStrategy | null
  hold: string
  locked: boolean
}

export function RelayGroups({
  status,
  selected,
  onSelect,
}: {
  status: RelayMonitorStatus
  selected?: string
  onSelect: (name: string) => void
}) {
  const { t } = useTranslation()
  const copy = useNetworkCopy()
  const { proxyView, isProxyViewError } = useProxiesData()
  const [draft, setDraft] = useState<Editor>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { groups, profileUid, group: primary } = status
  const atLimit =
    groups.filter((g) => g.group !== primary).length >= maxExtraGroups
  const available = isProxyViewError
    ? []
    : (proxyView?.groups ?? []).filter(
        (g) =>
          g.type === 'Selector' &&
          g.name !== 'GLOBAL' &&
          !groups.some((row) => row.group === g.name),
      )
  const target = available.find((g) => g.name === draft?.group)
  const options = target ? eligibleRelayNodes(target, proxyView?.records) : []
  const editing = groups.find((g) => g.group === draft?.group)
  const validHold =
    draft && /^\d+$/.test(draft.hold) && Number(draft.hold) <= 3600
  const open = (row?: RelayGroupStatus) => {
    setError('')
    setDraft({
      adding: !row,
      group: row?.group ?? available[0]?.name ?? '',
      strategy: row?.policy?.strategy ?? null,
      hold: String(row?.policy?.holdSeconds ?? (row ? 0 : 120)),
      locked: row?.policy?.locked ?? false,
    })
  }
  const save = async (group: string, policy: RelayGroupPolicy | null) => {
    if (busy || !profileUid) return
    setBusy(true)
    setError('')
    try {
      await saveRelayGroup(profileUid, group, policy)
      onSelect(policy || group === primary ? group : '')
      setDraft(undefined)
    } catch (cause) {
      setError(errorDetail(cause))
    } finally {
      setBusy(false)
    }
  }
  const toggleLock = (row: RelayGroupStatus) => {
    const policy = row.policy ?? {
      strategy: null,
      holdSeconds: 0,
      locked: false,
    }
    const reset =
      row.group === primary &&
      policy.locked &&
      !policy.strategy &&
      !policy.holdSeconds
    void save(row.group, reset ? null : { ...policy, locked: !policy.locked })
  }

  return (
    <Stack spacing={1} sx={{ mb: 2 }}>
      <Stack
        direction="row"
        sx={{ alignItems: 'center', gap: 1, flexWrap: 'wrap' }}
      >
        <Typography
          variant="body2"
          color="text.secondary"
          sx={{ flex: '1 1 220px' }}
        >
          {copy(
            '每个订阅可在默认组之外添加 4 个业务组。分流规则决定哪些连接使用这些组。',
            'Each profile supports four groups in addition to the default. Routing rules determine which connections use them.',
          )}
        </Typography>
        <Button
          size="small"
          variant="outlined"
          startIcon={<AddRounded />}
          disabled={busy || atLimit}
          onClick={() => open()}
        >
          {copy('添加业务组', 'Add group')}
        </Button>
      </Stack>
      {groups.map((row) => {
        const { group, policy, node, holdRemaining } = row
        const current = selected === group
        const strategy = strategyId(policy?.strategy ?? status.strategy)
        const locked = !!policy?.locked
        return (
          <Stack
            key={group}
            direction="row"
            sx={{
              alignItems: 'center',
              gap: 0.5,
              pr: 1,
              flexWrap: 'wrap',
              border: '1px solid',
              borderRadius: 2,
              borderColor: current ? 'primary.main' : 'divider',
              bgcolor: current ? 'action.selected' : undefined,
            }}
          >
            <ButtonBase
              aria-pressed={current}
              onClick={() => onSelect(group)}
              sx={{
                flex: '1 1 180px',
                minWidth: 0,
                p: 1.25,
                gap: 1,
                textAlign: 'start',
                borderRadius: 2,
              }}
            >
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography variant="body2" sx={{ fontWeight: 650 }}>
                  {group}
                  {group === primary && copy(' · 默认组', ' · Default')}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {node ?? t('proxies.page.smartGroup.waiting')} ·{' '}
                  {t(`center.strategy.${strategy}`)}
                </Typography>
              </Box>
              <Chip
                size="small"
                color={locked ? 'warning' : 'default'}
                label={
                  locked
                    ? copy('已锁定', 'Locked')
                    : holdRemaining
                      ? copy(
                          `保持 ${holdRemaining} 秒`,
                          `Hold ${holdRemaining} s`,
                        )
                      : row.stage === 'waiting'
                        ? copy('待检测', 'Waiting')
                        : t('center.auto')
                }
              />
            </ButtonBase>
            <Button
              size="small"
              disabled={busy}
              onClick={() => toggleLock(row)}
              startIcon={locked ? <LockOpenRounded /> : <LockRounded />}
            >
              {locked ? copy('解锁', 'Unlock') : copy('锁定', 'Lock')}
            </Button>
            <Button size="small" disabled={busy} onClick={() => open(row)}>
              {t('center.edit')}
            </Button>
          </Stack>
        )
      })}
      {error && !draft && <Alert severity="error">{error}</Alert>}
      {draft && (
        <Dialog
          open
          fullWidth
          maxWidth="xs"
          onClose={busy ? undefined : () => setDraft(undefined)}
        >
          <DialogTitle>
            {draft.adding ? copy('添加业务组', 'Add group') : draft.group}
          </DialogTitle>
          <DialogContent dividers>
            <Stack spacing={2}>
              {draft.adding &&
                (available.length ? (
                  <TextField
                    select
                    label={copy('业务策略组', 'Selector group')}
                    value={target?.name ?? ''}
                    disabled={busy}
                    onChange={(e) =>
                      setDraft({ ...draft, group: e.target.value })
                    }
                  >
                    {available.map((g) => (
                      <MenuItem key={g.name} value={g.name}>
                        {g.name}
                      </MenuItem>
                    ))}
                  </TextField>
                ) : (
                  <Alert severity="info">
                    {copy(
                      '没有未配置的手动策略组。请先在代理页检查当前订阅的策略组。',
                      'No additional selector groups are available. Check this profile on the Proxies page.',
                    )}
                  </Alert>
                ))}
              {target && options.length < 2 ? (
                <Alert severity="info">
                  {t('proxies.page.smartGroup.tooFew')}
                </Alert>
              ) : target && !options.some((m) => m.name === target.now) ? (
                <Alert severity="info">
                  {t('proxies.page.smartGroup.chooseNode')}
                </Alert>
              ) : null}
              <TextField
                select
                disabled={busy}
                label={t('center.line.strategy')}
                value={draft.strategy ? strategyId(draft.strategy) : 'inherit'}
                onChange={(e) => {
                  const next = e.target.value
                  setDraft({
                    ...draft,
                    strategy:
                      next === 'custom'
                        ? defaultWeights
                        : (strategies.find((s) => s === next) ?? null),
                  })
                }}
              >
                <MenuItem value="inherit">
                  {copy('跟随全局偏好', 'Use global preference')} ·{' '}
                  {t(`center.strategy.${strategyId(status.strategy)}`)}
                </MenuItem>
                {[...strategies, 'custom' as const].map((strategy) => (
                  <MenuItem key={strategy} value={strategy}>
                    {t(`center.strategy.${strategy}`)}
                  </MenuItem>
                ))}
              </TextField>
              {draft.strategy && typeof draft.strategy === 'object' && (
                <LineWeights
                  value={draft.strategy}
                  onChange={(strategy) => setDraft({ ...draft, strategy })}
                />
              )}
              <TextField
                label={copy('最短保持时间（秒）', 'Minimum hold (seconds)')}
                value={draft.hold}
                disabled={busy}
                onChange={(e) => setDraft({ ...draft, hold: e.target.value })}
                slotProps={{ htmlInput: { inputMode: 'numeric' } }}
                error={!validHold}
                helperText={copy(
                  '输入 0–3600 的整数。开始监测或更换节点后，保持期内仅在复测确认断线时切换。',
                  'Enter 0–3600. After monitoring starts or the node changes, only a confirmed outage can override the hold.',
                )}
              />
              <FormControlLabel
                control={
                  <Switch
                    checked={draft.locked}
                    disabled={busy}
                    onChange={(_, locked) => setDraft({ ...draft, locked })}
                  />
                }
                label={copy(
                  '锁定为手动选线，断线也不自动切换',
                  'Lock to manual selection, even during outages',
                )}
              />
              {error && <Alert severity="error">{error}</Alert>}
            </Stack>
          </DialogContent>
          <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
            {editing?.policy && !draft.adding && (
              <Button
                color="warning"
                disabled={busy}
                sx={{ mr: 'auto' }}
                onClick={() => save(draft.group, null)}
              >
                {draft.group === primary
                  ? copy('恢复全局偏好并解锁', 'Reset and unlock')
                  : copy('移除业务组', 'Remove group')}
              </Button>
            )}
            <Button disabled={busy} onClick={() => setDraft(undefined)}>
              {t('center.cancel')}
            </Button>
            <Button
              variant="contained"
              disabled={
                busy ||
                !validHold ||
                (draft.adding
                  ? !target || atLimit || options.length < 2
                  : !editing)
              }
              onClick={() =>
                save(draft.group, {
                  strategy: draft.strategy,
                  holdSeconds: Number(draft.hold),
                  locked: draft.locked,
                })
              }
            >
              {t('center.save')}
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </Stack>
  )
}
