import { GitHub, HelpOutlineRounded } from '@mui/icons-material'
import { Box, ButtonGroup, IconButton, Grid } from '@mui/material'
import { useLockFn } from 'ahooks'
import { useTranslation } from 'react-i18next'

import { BasePage } from '@/components/base'
import SettingClash from '@/components/setting/setting-clash'
import SettingSystem from '@/components/setting/setting-system'
import SettingVergeAdvanced from '@/components/setting/setting-verge-advanced'
import SettingVergeBasic from '@/components/setting/setting-verge-basic'
import { showNotice } from '@/services/notice-service'
import { openExternalUrl } from '@/utils/open-external-url'

const SettingPage = () => {
  const { t } = useTranslation()

  const onError = (err: any) => {
    showNotice.error(err)
  }

  const toGithubRepo = useLockFn(() =>
    openExternalUrl('https://github.com/ManYmf/RelayPilot').catch(onError),
  )

  const toGithubDoc = useLockFn(() =>
    openExternalUrl('https://github.com/ManYmf/RelayPilot#readme').catch(
      onError,
    ),
  )

  const sectionCardSx = {
    borderRadius: 3.5,
    background: 'var(--rp-surface-card)',
    backdropFilter: 'blur(14px)',
    border: '1px solid var(--rp-border-subtle)',
    boxShadow: 'var(--rp-shadow-card)',
    overflow: 'hidden',
    transition: 'border-color 220ms ease, box-shadow 240ms ease',
    '&:hover': {
      borderColor: 'var(--rp-border-strong)',
      boxShadow: 'var(--rp-shadow-card-hover)',
    },
  } as const

  return (
    <BasePage
      title={t('settings.page.title')}
      header={
        <ButtonGroup
          variant="contained"
          aria-label={t('settings.page.actionsGroupLabel')}
        >
          <IconButton
            size="medium"
            color="inherit"
            title={t('settings.page.actions.manual')}
            onClick={toGithubDoc}
          >
            <HelpOutlineRounded fontSize="inherit" />
          </IconButton>
          <IconButton
            size="medium"
            color="inherit"
            title={t('settings.page.actions.github')}
            onClick={toGithubRepo}
          >
            <GitHub fontSize="inherit" />
          </IconButton>
        </ButtonGroup>
      }
    >
      <Grid container spacing={1.75} columns={{ xs: 6, sm: 6, md: 12 }}>
        <Grid size={6}>
          <Box sx={{ ...sectionCardSx, mb: 1.75 }}>
            <SettingSystem onError={onError} />
          </Box>
          <Box sx={sectionCardSx}>
            <SettingClash onError={onError} />
          </Box>
        </Grid>
        <Grid size={6}>
          <Box sx={{ ...sectionCardSx, mb: 1.75 }}>
            <SettingVergeBasic onError={onError} />
          </Box>
          <Box sx={sectionCardSx}>
            <SettingVergeAdvanced onError={onError} />
          </Box>
        </Grid>
      </Grid>
    </BasePage>
  )
}

export default SettingPage
