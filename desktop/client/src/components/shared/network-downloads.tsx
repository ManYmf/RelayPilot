import { DownloadRounded, OpenInNewRounded } from '@mui/icons-material'
import {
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
import { useTranslation } from 'react-i18next'

import { openNetworkSite } from '@/services/network-tools'

const tools = [
  ['campus', 'aTrust'],
  ['tailscale', 'Tailscale'],
  ['ssh', 'OpenSSH'],
  ['code', 'VS Code'],
  ['extension', 'Remote - SSH'],
] as const

export function NetworkDownloads() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const title = t('connections.tools.title')
  return (
    <>
      <Button
        size="small"
        startIcon={<DownloadRounded />}
        onClick={() => setOpen(true)}
      >
        {title}
      </Button>
      {open && (
        <Dialog
          open
          fullWidth
          maxWidth="sm"
          onClose={() => setOpen(false)}
          aria-labelledby="tools-title"
        >
          <DialogTitle id="tools-title">{title}</DialogTitle>
          <DialogContent dividers>
            <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
              {t('connections.tools.hint')}
            </Typography>
            {tools.map(([key, name]) => (
              <Stack
                key={key}
                direction="row"
                sx={{
                  py: 1.25,
                  alignItems: 'center',
                  gap: 1,
                  flexWrap: 'wrap',
                }}
              >
                <Box sx={{ flex: '1 1 230px' }}>
                  <Typography variant="subtitle2">{name}</Typography>
                  <Typography variant="body2" color="text.secondary">
                    {t(`connections.tools.${key}`)}
                  </Typography>
                </Box>
                <Button
                  size="small"
                  sx={{ textTransform: 'none' }}
                  endIcon={<OpenInNewRounded />}
                  onClick={() => openNetworkSite(key)}
                >
                  {t(`connections.tools.action.${key}`)}
                </Button>
              </Stack>
            ))}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setOpen(false)}>
              {t('shared.actions.close')}
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </>
  )
}
