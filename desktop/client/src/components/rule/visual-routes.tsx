import {
  AddRounded,
  DeleteOutlineRounded,
  EditOutlined,
  KeyboardArrowDownRounded,
  KeyboardArrowUpRounded,
  UndoRounded,
} from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  LinearProgress,
  Stack,
  Switch,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useBlocker, useNavigate } from 'react-router'

import { Panel } from '@/components/center/panel'
import { useProfiles } from '@/hooks/use-profiles'
import { useTargetLabel } from '@/hooks/use-target-label'
import { useVerge } from '@/hooks/use-verge'
import {
  useClashConfigData,
  useProxiesData,
} from '@/providers/app-data-context'
import type { VisualRoute } from '@/services/bindings'
import { showNotice } from '@/services/notice-service'
import { saveRoutes, testRoutes } from '@/services/visual-routes'
import { reordered, routeTargets, sameRules } from '@/utils/visual-routes'

import { RouteInput, RouteProbe } from './route-input'

const empty: VisualRoute[] = []

export function VisualRoutes() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { current, profiles } = useProfiles()
  const { verge } = useVerge()
  if (!profiles || !verge) return <LinearProgress />
  if (!current?.uid)
    return (
      <Alert
        severity="info"
        action={
          <Button
            size="small"
            color="inherit"
            onClick={() => navigate('/profile')}
          >
            {t('layout.components.navigation.tabs.profiles')}
          </Button>
        }
      >
        {t('center.routing.unloaded')}
      </Alert>
    )
  return (
    <Editor
      key={current.uid}
      profile={current.uid}
      name={current.name || ''}
      smart={current.smart_group}
      saved={verge.relay_visual_rules?.[current.uid] ?? empty}
    />
  )
}

function Editor({
  profile,
  name,
  smart,
  saved,
}: {
  profile: string
  name: string
  smart?: string | null
  saved: VisualRoute[]
}) {
  const { t } = useTranslation()
  const { proxyView, isProxyViewError } = useProxiesData()
  const { clashConfig } = useClashConfigData()
  const groups = proxyView?.groups.map((g) => g.name)
  const available = !!groups && !isProxyViewError
  const targets = routeTargets(available ? groups : [], smart)
  const title = useTargetLabel(smart)
  const [draft, setDraft] = useState<{
    base: VisualRoute[]
    rows: VisualRoute[]
    undo: VisualRoute[][]
  }>()
  const [previous, setPrevious] = useState<VisualRoute[]>()
  const [edit, setEdit] = useState<number>()
  const [confirm, setConfirm] = useState(false)
  const [saving, setSaving] = useState(false)
  const [issue, setIssue] = useState('')
  const rows = draft?.rows ?? saved
  const keys = new Map<string, number>()
  const rowKeys = rows.map((entry) => {
    const id = JSON.stringify([entry.kind, entry.value, entry.target])
    const count = keys.get(id) ?? 0
    keys.set(id, count + 1)
    return id + '#' + count
  })
  const dirty = !!draft && !sameRules(draft.rows, draft.base)
  const stale = !!draft && !sameRules(draft.base, saved)
  const blocker = useBlocker(dirty || saving)
  const change = (next: VisualRoute[]) => {
    setEdit(undefined)
    setIssue('')
    const base = draft?.base ?? saved
    setDraft(
      sameRules(next, base)
        ? undefined
        : {
            base,
            rows: next,
            undo: [rows, ...(draft?.undo ?? [])].slice(0, 32),
          },
    )
  }
  const undo = () => {
    if (!draft?.undo.length) return
    const [restored, ...rest] = draft.undo
    setDraft(
      sameRules(restored, draft.base)
        ? undefined
        : { ...draft, rows: restored, undo: rest },
    )
    setIssue('')
  }
  const apply = async () => {
    if (saving || !dirty || stale) return
    setSaving(true)
    try {
      const check = await testRoutes(rows, null)
      if (check.issue) {
        setIssue(
          '#' +
            ((check.index ?? 0) + 1) +
            ' · ' +
            t(`center.routing.${check.issue}`),
        )
        return
      }
      if (!(await saveRoutes(profile, saved, rows))) throw Error()
      setPrevious(saved)
      setDraft(undefined)
      setIssue('')
      showNotice.success('center.done')
    } catch {
      setIssue(t('center.routing.error'))
    } finally {
      setSaving(false)
      setConfirm(false)
    }
  }
  return (
    <Stack spacing={1.5}>
      {clashConfig?.mode !== 'rule' && (
        <Alert severity="info">{t('center.routing.inactive')}</Alert>
      )}
      {!available && (
        <Alert severity="warning">{t('center.routing.noGroups')}</Alert>
      )}
      <Panel
        title={name || t('center.routing.header')}
        hint={t('center.routing.about')}
        action={
          <Button
            startIcon={<AddRounded />}
            size="small"
            variant="outlined"
            disabled={saving || rows.length >= 128 || stale}
            onClick={() => setEdit(rows.length)}
          >
            {t('center.routing.new')}
          </Button>
        }
      >
        <Stack spacing={1.25} divider={<Divider />}>
          {!rows.length && (
            <Alert severity="info">{t('center.routing.empty')}</Alert>
          )}
          {rows.map((entry, index) => {
            const orphan =
              available && entry.enabled && !targets.includes(entry.target)
            return (
              <Stack
                direction="row"
                key={rowKeys[index]}
                sx={{ gap: 1, alignItems: 'center', flexWrap: 'wrap' }}
              >
                <Typography variant="caption" color="text.secondary">
                  #{index + 1}
                </Typography>
                <Switch
                  size="small"
                  checked={entry.enabled}
                  disabled={saving || stale}
                  slotProps={{
                    input: {
                      'aria-label':
                        t('center.routing.enabled') + ' ' + (index + 1),
                    },
                  }}
                  onChange={(_, enabled) =>
                    change(
                      rows.map((r, i) =>
                        i === index ? { ...entry, enabled } : r,
                      ),
                    )
                  }
                />
                <Box
                  sx={{
                    flex: '1 1 168px',
                    minWidth: 0,
                    opacity: entry.enabled ? 1 : 0.65,
                  }}
                >
                  <Typography variant="body2" sx={{ fontWeight: 650 }}>
                    {entry.value}
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    {t(`center.routing.${entry.kind}`)} → {title(entry.target)}
                  </Typography>
                  {orphan && (
                    <Typography variant="body2" color="warning.main">
                      {t('center.routing.unavailable')}
                    </Typography>
                  )}
                </Box>
                <Stack direction="row" sx={{ ml: 'auto' }}>
                  <IconButton
                    size="small"
                    disabled={saving || stale || !index}
                    aria-label={t('center.moveUp')}
                    onClick={() => change(reordered(rows, index, -1))}
                  >
                    <KeyboardArrowUpRounded />
                  </IconButton>
                  <IconButton
                    size="small"
                    disabled={saving || stale || index === rows.length - 1}
                    aria-label={t('center.moveDown')}
                    onClick={() => change(reordered(rows, index, 1))}
                  >
                    <KeyboardArrowDownRounded />
                  </IconButton>
                  <IconButton
                    size="small"
                    disabled={saving || stale}
                    aria-label={t('center.routing.edit')}
                    onClick={() => setEdit(index)}
                  >
                    <EditOutlined fontSize="small" />
                  </IconButton>
                  <IconButton
                    size="small"
                    disabled={saving || stale}
                    aria-label={t('center.routing.remove')}
                    onClick={() => change(rows.filter((_, i) => i !== index))}
                  >
                    <DeleteOutlineRounded fontSize="small" />
                  </IconButton>
                </Stack>
              </Stack>
            )
          })}
          {issue && <Alert severity="warning">{issue}</Alert>}
          {stale && (
            <Alert severity="warning">{t('center.routing.modified')}</Alert>
          )}
          <Stack
            direction="row"
            sx={{ alignItems: 'center', flexWrap: 'wrap', gap: 1 }}
          >
            {dirty && (
              <>
                <Typography variant="caption" color="text.secondary">
                  {t('center.draft')}
                </Typography>
                <Button
                  size="small"
                  disabled={saving || !draft?.undo.length}
                  startIcon={<UndoRounded />}
                  onClick={undo}
                >
                  {t('center.routing.undo')}
                </Button>
                <Button
                  size="small"
                  disabled={saving}
                  onClick={() => {
                    setDraft(undefined)
                    setIssue('')
                  }}
                >
                  {t('center.discard')}
                </Button>
              </>
            )}
            {!dirty && previous && (
              <Button size="small" onClick={() => change(previous)}>
                {t('center.routing.undoSave')}
              </Button>
            )}
            <Button
              variant="contained"
              sx={{ ml: 'auto' }}
              disabled={saving || !dirty || stale}
              onClick={() => setConfirm(true)}
            >
              {t('center.routing.confirm')}
            </Button>
          </Stack>
        </Stack>
      </Panel>
      <RouteProbe rules={rows} targets={targets} smart={smart} />
      {edit !== undefined && (
        <RouteInput
          rules={rows}
          targets={targets}
          smart={smart}
          index={edit}
          close={() => setEdit(undefined)}
          accept={change}
        />
      )}
      {confirm && (
        <Dialog open onClose={saving ? undefined : () => setConfirm(false)}>
          <DialogTitle>{t('center.routing.confirm')}</DialogTitle>
          <DialogContent>
            {t('center.routing.applyHint', {
              count: rows.filter((row) => row.enabled).length,
            })}
            {saving && <LinearProgress />}
          </DialogContent>
          <DialogActions>
            <Button disabled={saving} onClick={() => setConfirm(false)}>
              {t('center.cancel')}
            </Button>
            <Button
              variant="contained"
              disabled={stale || saving}
              onClick={apply}
            >
              {t('center.apply')}
            </Button>
          </DialogActions>
        </Dialog>
      )}
      {blocker.state === 'blocked' && (
        <Dialog open onClose={() => blocker.reset()}>
          <DialogTitle>{t('center.routing.leave')}</DialogTitle>
          <DialogActions>
            <Button onClick={() => blocker.reset()}>
              {t('center.cancel')}
            </Button>
            <Button
              color="error"
              onClick={() => blocker.proceed()}
              disabled={saving}
            >
              {t('center.discard')}
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </Stack>
  )
}
