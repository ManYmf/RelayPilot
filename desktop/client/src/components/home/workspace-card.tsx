import { ArrowOutwardRounded, AddRounded } from '@mui/icons-material'
import { Box, Button, ButtonBase, Stack, Typography } from '@mui/material'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { Panel } from '@/components/center/panel'
import { WorkspaceSymbol } from '@/components/center/workspace-launch'
import { openWorkspace } from '@/services/workspaces'
import { byRecent, useLaunch, workspaces } from '@/store/workspaces'

export function WorkspaceCard() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const favorites = byRecent(
    workspaces.useValue().filter((item) => item.favorite),
  ).slice(0, 3)
  const busy = useLaunch()?.status === 'opening'
  return (
    <Panel
      title={t('center.home.workspace')}
      action={
        <Button size="small" onClick={() => navigate('/workspace')}>
          {t('center.more')}
        </Button>
      }
    >
      {favorites.length ? (
        <Stack spacing={0.5}>
          {favorites.map((item) => (
            <ButtonBase
              key={item.id}
              disabled={busy}
              onClick={() => openWorkspace(item)}
              sx={{
                py: 0.9,
                px: 0.8,
                gap: 1,
                borderRadius: 1.5,
                color: 'primary.main',
                '&:hover': { bgcolor: 'action.hover' },
              }}
            >
              <WorkspaceSymbol tool={item.tool} />
              <Typography
                variant="body2"
                noWrap
                sx={{
                  flex: 1,
                  textAlign: 'start',
                  fontWeight: 600,
                  color: 'text.primary',
                }}
              >
                {item.title}
              </Typography>
              <ArrowOutwardRounded sx={{ fontSize: 16 }} />
            </ButtonBase>
          ))}
        </Stack>
      ) : (
        <Box sx={{ display: 'grid', placeItems: 'center', py: 2 }}>
          <Button
            variant="outlined"
            startIcon={<AddRounded />}
            size="small"
            onClick={() => navigate('/workspace?new=1')}
          >
            {t('center.home.create')}
          </Button>
        </Box>
      )}
    </Panel>
  )
}
