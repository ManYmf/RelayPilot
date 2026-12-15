import {
  Alert,
  Box,
  Button,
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

import { Panel } from '@/components/center/panel'
import { useTargetLabel } from '@/hooks/use-target-label'
import type { MatchKind, RoutePreview, VisualRoute } from '@/services/bindings'
import { testRoutes } from '@/services/visual-routes'

const sample = {
  domain: 'www.example.org',
  suffix: 'example.org',
  process: 'Code.exe',
  network: '192.0.2.0/24',
}

type InputProps = {
  rules: VisualRoute[]
  targets: string[]
  smart?: string | null
}

export function RouteInput({
  rules,
  targets,
  smart,
  index,
  close,
  accept,
}: InputProps & {
  index: number
  close: () => void
  accept: (rules: VisualRoute[]) => void
}) {
  const { t } = useTranslation()
  const title = useTargetLabel(smart)
  const existing = rules[index]
  const [entry, setEntry] = useState<VisualRoute>(
    existing ?? {
      kind: 'domain',
      value: '',
      target: 'DIRECT',
      enabled: true,
    },
  )
  const [issue, setIssue] = useState<string>()
  const [busy, setBusy] = useState(false)
  const patch = (change: Partial<VisualRoute>) => {
    setIssue(undefined)
    setEntry((item) => ({ ...item, ...change }))
  }
  const missing = !targets.includes(entry.target)
  const ok = async () => {
    if (busy) return
    setBusy(true)
    const next = [...rules]
    next[index] = { ...entry, value: entry.value.trim() }
    try {
      const result = await testRoutes(next, null)
      if (result.issue) setIssue(t(`center.routing.${result.issue}`))
      else accept(next)
    } catch {
      setIssue(t('center.fetchError'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open fullWidth maxWidth="xs" onClose={busy ? undefined : close}>
      <DialogTitle>
        {t(existing ? 'center.routing.edit' : 'center.routing.new')}
      </DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 2, pt: 1 }}>
          <TextField
            size="small"
            select
            label={t('center.routing.kind')}
            value={entry.kind}
            disabled={busy}
            onChange={(e) => patch({ kind: e.target.value as MatchKind })}
          >
            {(['domain', 'suffix', 'process', 'network'] as const).map(
              (kind) => (
                <MenuItem key={kind} value={kind}>
                  {t(`center.routing.${kind}`)}
                </MenuItem>
              ),
            )}
          </TextField>
          <TextField
            size="small"
            label={t('center.routing.value')}
            value={entry.value}
            placeholder={sample[entry.kind]}
            helperText={t('center.routing.kindHint')}
            onChange={(e) => patch({ value: e.target.value })}
            disabled={busy}
          />
          <TextField
            size="small"
            select
            disabled={busy}
            label={t('center.routing.target')}
            value={entry.target}
            onChange={(e) => patch({ target: e.target.value })}
            error={missing}
          >
            {missing && (
              <MenuItem value={entry.target} disabled>
                {entry.target}
              </MenuItem>
            )}
            {targets.map((id) => (
              <MenuItem
                key={id}
                sx={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}
                value={id}
              >
                {title(id)}
              </MenuItem>
            ))}
          </TextField>
          {entry.target === 'DIRECT' && (
            <Typography variant="body2" color="text.secondary">
              {t('center.routing.directHint')}
            </Typography>
          )}
          {missing && (
            <Alert severity="warning">{t('center.routing.unavailable')}</Alert>
          )}
          <FormControlLabel
            control={
              <Switch
                disabled={busy}
                checked={entry.enabled}
                onChange={(_, enabled) => patch({ enabled })}
              />
            }
            label={t('center.routing.enabled')}
          />
          {issue && <Alert severity="warning">{issue}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button disabled={busy} onClick={close}>
          {t('center.cancel')}
        </Button>
        <Button
          variant="contained"
          disabled={busy || !entry.value.trim() || (missing && entry.enabled)}
          onClick={ok}
        >
          {t(existing ? 'center.ok' : 'center.add')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

export function RouteProbe({ rules, targets, smart }: InputProps) {
  const { t } = useTranslation()
  const title = useTargetLabel(smart)
  const [kind, setKind] = useState<MatchKind>('domain')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [tested, setTested] = useState<{
    rules: VisualRoute[]
    result: RoutePreview | null
  }>()
  const result = tested?.rules === rules ? tested.result : undefined
  const hit = result?.index != null ? rules[result.index] : undefined
  async function run() {
    if (busy || !value.trim()) return
    setBusy(true)
    const result = await testRoutes(rules, { kind, value: value.trim() }).catch(
      () => null,
    )
    setTested({ rules, result })
    setBusy(false)
  }
  return (
    <Panel title={t('center.routing.try')} hint={t('center.routing.probeHint')}>
      <Stack
        component="form"
        direction="row"
        sx={{ gap: 1.5, flexWrap: 'wrap', alignItems: 'center' }}
        onSubmit={(e) => {
          e.preventDefault()
          void run()
        }}
      >
        <TextField
          select
          size="small"
          label={t('center.routing.kind')}
          disabled={busy}
          sx={{ minWidth: 140 }}
          value={kind}
          onChange={(e) => {
            setKind(e.target.value as MatchKind)
            setTested(undefined)
          }}
        >
          {(['domain', 'process', 'network'] as const).map((id) => (
            <MenuItem key={id} value={id}>
              {t(
                id === 'network' ? 'center.routing.ip' : `center.routing.${id}`,
              )}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          size="small"
          label={t('center.routing.value')}
          value={value}
          disabled={busy}
          sx={{ flex: '1 1 180px' }}
          placeholder={kind === 'network' ? '192.0.2.5' : sample[kind]}
          onChange={(e) => {
            setValue(e.target.value)
            setTested(undefined)
          }}
        />
        <Button
          type="submit"
          variant="outlined"
          disabled={!value.trim() || busy}
        >
          {t('center.routing.try')}
        </Button>
      </Stack>
      {result !== undefined && (
        <Box sx={{ mt: 1.5 }}>
          {!result ? (
            <Alert severity="error">{t('center.fetchError')}</Alert>
          ) : result.issue ? (
            <Alert severity="warning">
              {t(`center.routing.${result.issue}`)}
            </Alert>
          ) : hit && result.index !== null ? (
            <Alert
              severity={targets.includes(hit.target) ? 'success' : 'warning'}
            >
              {t('center.routing.matched', {
                index: result.index + 1,
                target: targets.includes(hit.target)
                  ? title(hit.target)
                  : t('center.routing.unavailable'),
              })}
            </Alert>
          ) : (
            <Alert severity="info">{t('center.routing.miss')}</Alert>
          )}
        </Box>
      )}
    </Panel>
  )
}
