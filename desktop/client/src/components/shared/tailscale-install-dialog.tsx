import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  LinearProgress,
  Stack,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { TaskCenterButton } from '@/components/shared/task-center-button'
import { installTailscale } from '@/services/component-inventory'
import { useComponentSession } from '@/store/component-session'

// Keep this pin aligned with src-tauri/src/mesh/install.ps1.
const installerVersion = '1.106.5'

interface InstallProps {
  disabled: boolean
  onClose: () => void
}

export function TailscaleInstallDialog({ disabled, onClose }: InstallProps) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const { pending } = useComponentSession()
  const install = async () => {
    if (busy || disabled || pending) return
    setBusy(true)
    try {
      const outcome = await installTailscale()
      if (outcome === 'completed' || outcome === 'unverified') onClose()
    } catch {
      // The shared mutation service reports the installer error.
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog maxWidth="xs" fullWidth open onClose={busy ? undefined : onClose}>
      <DialogTitle>{t('connections.mesh.action.install')}</DialogTitle>
      <DialogContent>
        <Typography variant="body2">
          {t('connections.mesh.confirmInstall', { version: installerVersion })}
        </Typography>
        {busy && (
          <Stack spacing={1} sx={{ mt: 2 }} role="status">
            <LinearProgress />
            <Typography variant="body2">
              {t('connections.mesh.installing')}
            </Typography>
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        {busy ? (
          <TaskCenterButton />
        ) : (
          <Button onClick={onClose}>{t('shared.actions.cancel')}</Button>
        )}
        <Button
          disabled={disabled || busy || !!pending}
          variant="contained"
          onClick={() => void install()}
        >
          {t('connections.mesh.action.install')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
