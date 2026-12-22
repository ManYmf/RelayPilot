import { AutoAwesomeRounded } from '@mui/icons-material'
import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Box,
  FormControlLabel,
  MenuItem,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  PolicyImportDialog,
  type ImportDraft,
} from '@/components/profile/policy-import-dialog'
import { useNetworkCopy } from '@/hooks/use-network-copy'
import { useProfiles } from '@/hooks/use-profiles'
import { useAppRefreshers, useProxiesData } from '@/providers/app-data-context'
import { patchProfile } from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { errorDetail } from '@/services/notice-service'
import { eligibleRelayNodes } from '@/utils/relay-group-route'

const templateName = 'RelayPilot 智能择优'
const template: ImportDraft = {
  name: templateName,
  text: `proxy-groups:
  - name: ${templateName}
    type: select
    include-all: true`,
}

export function SmartGroupControl() {
  const { t } = useTranslation()
  const copy = useNetworkCopy()
  const label = t('proxies.page.smartGroup.title')
  const { current, mutateProfiles } = useProfiles()
  const { proxyView } = useProxiesData()
  const { refreshProxy } = useAppRefreshers()
  const [open, setOpen] = useState(false)
  const [importDraft, setImportDraft] = useState<ImportDraft>()
  const [selected, setSelected] = useState('')
  const [confirmed, setConfirmed] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editingUid, setEditingUid] = useState<string | null>(null)
  const configured = current?.smart_group || ''
  const clearsPolicy = Boolean(
    configured &&
      configured !== selected &&
      Object.hasOwn(current?.relay_groups ?? {}, configured),
  )
  const groups = (proxyView?.groups ?? []).filter(
    (group) => group.type === 'Selector' && group.name !== 'GLOBAL',
  )
  const active = groups.find((group) => group.name === selected)
  const switched = open && (current?.uid ?? null) !== editingUid
  const options = active ? eligibleRelayNodes(active, proxyView?.records) : []

  const save = async () => {
    if (
      !current?.uid ||
      switched ||
      busy ||
      (clearsPolicy && confirmed !== configured)
    )
      return
    setBusy(true)
    setError('')
    try {
      const uid = current.uid
      await mutate(() => patchProfile(uid, { smart_group: selected }), {
        id: `patch-profile:${uid}`,
        errorNotice: false,
      })
      await mutateProfiles()
      setOpen(false)
    } catch (cause) {
      setError(errorDetail(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Tooltip title={configured ? `${label} · ${configured}` : label}>
        <Button
          size="small"
          variant={configured ? 'contained' : 'outlined'}
          aria-label={label}
          sx={{
            minWidth: 32,
            px: { xs: 0.75, md: 1 },
            gap: { xs: 0, md: 0.5 },
            whiteSpace: 'nowrap',
          }}
          onClick={() => {
            setEditingUid(current?.uid ?? null)
            setSelected(configured)
            setConfirmed('')
            setError('')
            setOpen(true)
          }}
        >
          <AutoAwesomeRounded fontSize="small" />
          <Box component="span" sx={{ display: { xs: 'none', md: 'inline' } }}>
            {label}
          </Box>
        </Button>
      </Tooltip>
      <Dialog
        open={open && !importDraft}
        onClose={busy ? undefined : () => setOpen(false)}
        fullWidth
        maxWidth="xs"
        aria-labelledby="smart-group-title"
      >
        <DialogTitle id="smart-group-title">{label}</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2}>
            <Typography variant="body2" color="text.secondary">
              {t('proxies.page.smartGroup.intro')}
            </Typography>
            <TextField
              select
              fullWidth
              label={copy('默认智能组', 'Default smart group')}
              value={selected}
              disabled={busy || !current || switched}
              onChange={(e) => {
                setSelected(e.target.value)
                setConfirmed('')
              }}
              slotProps={{
                select: { displayEmpty: true },
                inputLabel: { shrink: true },
              }}
            >
              <MenuItem value="">
                {copy('停用默认组', 'Disable default group')}
              </MenuItem>
              {selected && !active && (
                <MenuItem value={selected} disabled>
                  {t('proxies.page.smartGroup.unavailable', { name: selected })}
                </MenuItem>
              )}
              {groups.map((g) => (
                <MenuItem key={g.name} value={g.name}>
                  {g.name}
                </MenuItem>
              ))}
            </TextField>
            {clearsPolicy && (
              <Alert severity="warning">
                <FormControlLabel
                  control={
                    <Checkbox
                      disabled={busy}
                      checked={confirmed === configured}
                      onChange={(_, checked) =>
                        setConfirmed(checked ? configured : '')
                      }
                    />
                  }
                  label={copy(
                    `确认停用「${configured}」并清除该组的专属策略和锁定设置，其他业务组继续运行。`,
                    `Disable “${configured}” and clear its strategy and lock. Other groups will keep running.`,
                  )}
                />
              </Alert>
            )}
            {!clearsPolicy && !!current?.relay_groups && (
              <Typography variant="body2" color="text.secondary">
                {copy(
                  '在智能选线页管理各业务组。停用默认组不影响其他业务组。',
                  'Manage groups in Smart routing. Disabling the default group leaves other groups active.',
                )}
              </Typography>
            )}
            {selected && active && (
              <Typography variant="body2">
                {t('proxies.page.smartGroup.current', {
                  node: active.now || t('proxies.page.smartGroup.waiting'),
                })}
                <br />
                {t('proxies.page.smartGroup.nodes', { count: options.length })}
              </Typography>
            )}
            {selected &&
              active &&
              !options.some((m) => m.name === active.now) && (
                <Alert severity="info">
                  {t('proxies.page.smartGroup.chooseNode')}
                </Alert>
              )}
            {selected && active && options.length < 2 && (
              <Alert severity="info">
                {t('proxies.page.smartGroup.tooFew')}
              </Alert>
            )}
            {current && !switched && (
              <Button
                variant="outlined"
                disabled={busy}
                onClick={() => setImportDraft(template)}
              >
                {t('proxies.page.smartGroup.create')}
              </Button>
            )}
            {!current && (
              <Alert severity="info">
                {t('proxies.page.smartGroup.noProfile')}
              </Alert>
            )}
            {switched && (
              <Alert severity="warning">
                {t('proxies.page.smartGroup.changed')}
              </Alert>
            )}
            {error && (
              <Alert severity="error" role="alert">
                {error}
              </Alert>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={busy} onClick={() => setOpen(false)}>
            {t('shared.actions.close')}
          </Button>
          <Button
            variant="contained"
            disabled={
              busy ||
              !current ||
              switched ||
              (clearsPolicy && confirmed !== configured) ||
              (Boolean(selected) && (!active || options.length < 2))
            }
            onClick={save}
          >
            {t('shared.actions.save')}
          </Button>
        </DialogActions>
      </Dialog>
      {importDraft && (
        <PolicyImportDialog
          key={importDraft.name + importDraft.text}
          initial={importDraft}
          onClose={() => setImportDraft(undefined)}
          onAddSource={setImportDraft}
          onSaved={async () => {
            await Promise.all([mutateProfiles(), refreshProxy()])
            setSelected(templateName)
          }}
        />
      )}
    </>
  )
}
