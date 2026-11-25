import { AutoAwesomeRounded } from '@mui/icons-material'
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Box,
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
import { useProfiles } from '@/hooks/use-profiles'
import { useAppRefreshers, useProxiesData } from '@/providers/app-data-context'
import { patchProfile } from '@/services/cmds'
import { mutate } from '@/services/mutate'
import { errorDetail } from '@/services/notice-service'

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
  const label = t('proxies.page.smartGroup.title')
  const { current, mutateProfiles } = useProfiles()
  const { proxyView } = useProxiesData()
  const { refreshProxy } = useAppRefreshers()
  const [open, setOpen] = useState(false)
  const [importDraft, setImportDraft] = useState<ImportDraft>()
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editingUid, setEditingUid] = useState<string | null>(null)
  const configured = current?.smart_group || ''
  const groups = (proxyView?.groups ?? []).filter(
    (group) => group.type === 'Selector' && group.name !== 'GLOBAL',
  )
  const active = groups.find((group) => group.name === selected)
  const switched = open && (current?.uid ?? null) !== editingUid
  const eligible = (group: (typeof groups)[number]) => {
    const counts = new Map<string, number>()
    for (const member of group.members)
      counts.set(member.name, (counts.get(member.name) ?? 0) + 1)
    return group.members.filter(
      (m) =>
        m.kind === 'node' &&
        counts.get(m.name) === 1 &&
        ![
          'Direct',
          'Reject',
          'RejectDrop',
          'Compatible',
          'Pass',
          'PassRule',
          'Dns',
        ].includes(proxyView?.records[m.recordId]?.type ?? 'Direct'),
    )
  }
  const options = active ? eligible(active) : []

  const save = async () => {
    if (!current?.uid || switched || busy) return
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
              label={t('proxies.page.smartGroup.selector')}
              value={selected}
              disabled={busy || !current || switched}
              onChange={(e) => setSelected(e.target.value)}
              slotProps={{
                select: { displayEmpty: true },
                inputLabel: { shrink: true },
              }}
            >
              <MenuItem value="">{t('proxies.page.smartGroup.off')}</MenuItem>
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
