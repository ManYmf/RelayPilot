import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  LinearProgress,
  Radio,
  RadioGroup,
  Stack,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { TaskCenterButton } from '@/components/shared/task-center-button'
import { actionLabel, type ComponentRequest } from '@/utils/component-actions'

function instructions(
  { item, action }: ComponentRequest,
  localPackage: boolean,
) {
  switch (item.id) {
    case 'campus':
      if (action === 'uninstall') return 'apps'
      if (localPackage) return 'package'
      return action === 'update' ? 'portalUpdate' : 'portal'
    case 'extension':
      return action === 'update' ? 'extensionUpdate' : 'extension'
    case 'sshClient':
    case 'sshServer':
      if (action === 'update') return 'windowsUpdate'
      if (action === 'uninstall')
        return item.id === 'sshServer' ? 'removeServer' : 'removeSsh'
      return item.id
    case 'code':
      if (action === 'install') return 'editor'
      return 'editorChange'
    case 'tailscale':
      return 'winget'
  }
}

export function ComponentActionDialog({
  request,
  busy,
  onConfirm,
  onClose,
}: {
  request: ComponentRequest
  busy: boolean
  onConfirm: (localPackage: boolean) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const { item, name, action } = request
  const removal = action === 'uninstall'
  const campusPackage = item.id === 'campus' && !removal
  const [local, setLocal] = useState(false)
  const localPackage = campusPackage && local
  const label = t(
    `connections.tools.action.${actionLabel(item.id, action, localPackage)}`,
  )
  const wait = !campusPackage
    ? 'wait'
    : localPackage
      ? 'localWait'
      : action === 'update'
        ? 'portalUpdateWait'
        : 'portalWait'
  return (
    <Dialog maxWidth="xs" fullWidth open onClose={busy ? undefined : onClose}>
      <DialogTitle>
        {label} · {name}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={1.5}>
          {campusPackage && (
            <RadioGroup
              row
              aria-label={t('connections.tools.confirm.source')}
              value={localPackage ? 'local' : 'portal'}
              onChange={(_, value) => setLocal(value === 'local')}
            >
              <FormControlLabel
                value="portal"
                control={<Radio size="small" />}
                disabled={busy}
                label={t('connections.tools.confirm.automatic')}
              />
              <FormControlLabel
                value="local"
                control={<Radio size="small" />}
                disabled={busy}
                label={t('connections.tools.confirm.local')}
              />
            </RadioGroup>
          )}
          <Typography variant="body2">
            {t(
              `connections.tools.confirm.${instructions(request, localPackage)}`,
            )}
          </Typography>
          {campusPackage && (
            <Typography variant="body2" color="text.secondary">
              {t('connections.tools.confirm.campusWizard')}
            </Typography>
          )}
          {removal && (
            <Alert severity="warning">
              {t(
                item.id === 'extension'
                  ? 'connections.tools.confirm.removeExtension'
                  : 'connections.tools.confirm.removeShared',
              )}
            </Alert>
          )}
          {busy && (
            <Stack spacing={1} role="status">
              <LinearProgress />
              <Typography variant="body2">
                {t(`connections.tools.confirm.${wait}`)}
              </Typography>
            </Stack>
          )}
        </Stack>
      </DialogContent>
      <DialogActions>
        {busy ? (
          <TaskCenterButton />
        ) : (
          <Button onClick={onClose}>{t('shared.actions.cancel')}</Button>
        )}
        <Button
          variant="contained"
          color={removal ? 'error' : 'primary'}
          disabled={busy}
          onClick={() => onConfirm(localPackage)}
        >
          {label}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
