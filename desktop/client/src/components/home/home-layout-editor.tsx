import {
  KeyboardArrowDownRounded,
  KeyboardArrowUpRounded,
} from '@mui/icons-material'
import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  IconButton,
  MenuItem,
  Select,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useVerge } from '@/hooks/use-verge'
import { showNotice } from '@/services/notice-service'
import {
  defaults,
  type HomeLayout,
  isCompactModule,
  type ModuleId,
  saveHomeLayout,
} from '@/utils/home-layout'

export function HomeLayoutEditor({
  initial,
  close,
}: {
  initial: HomeLayout
  close: () => void
}) {
  const { t } = useTranslation()
  const [layout, setLayout] = useState(initial)
  const [busy, setBusy] = useState(false)
  const { verge, patchVerge } = useVerge()
  const labels = {
    workspace: t('center.home.workspace'),
    health: t('center.home.health'),
    history: t('center.home.history'),
    profile: t('home.page.settings.cards.profile'),
    proxy: t('home.page.settings.cards.currentProxy'),
    network: t('home.page.settings.cards.network'),
    mode: t('home.page.settings.cards.proxyMode'),
    traffic: t('home.page.settings.cards.traffic'),
    test: t('home.page.settings.cards.tests'),
    ip: t('home.page.settings.cards.ip'),
    clashinfo: t('home.page.settings.cards.clashInfo'),
    systeminfo: t('home.page.settings.cards.systemInfo'),
  }
  const active = layout.order.filter(
    (key) => !layout.compact || isCompactModule(key),
  )
  function swap(first: ModuleId, second: ModuleId) {
    const order = layout.order.map((key) =>
      key === first ? second : key === second ? first : key,
    )
    setLayout({ ...layout, order })
  }
  async function save() {
    setBusy(true)
    try {
      await patchVerge({
        home_cards: saveHomeLayout(verge?.home_cards, layout),
      })
      close()
    } catch (error) {
      showNotice.error(error)
      setBusy(false)
    }
  }
  return (
    <Dialog open fullWidth maxWidth="sm" onClose={busy ? undefined : close}>
      <DialogTitle>{t('center.home.layout')}</DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 1.25 }}>
          <ToggleButtonGroup
            exclusive
            size="small"
            value={layout.compact ? 'compact' : 'pro'}
            aria-label={t('center.home.mode')}
            onChange={(_, v) =>
              v && setLayout({ ...layout, compact: v === 'compact' })
            }
          >
            <ToggleButton value="compact">{t('center.compact')}</ToggleButton>
            <ToggleButton value="pro">{t('center.pro')}</ToggleButton>
          </ToggleButtonGroup>
          <Typography variant="body2" color="text.secondary">
            {t('center.home.hint')}
          </Typography>
          <Stack spacing={0.65}>
            {active.map((key, index) => (
              <Stack
                sx={{ gap: 0.3, alignItems: 'center', flexWrap: 'wrap' }}
                direction="row"
                key={key}
              >
                <FormControlLabel
                  sx={{ mr: 0.5, flex: 1, minWidth: 135 }}
                  control={
                    <Checkbox
                      checked={layout[key]}
                      onChange={(_, value) =>
                        setLayout({ ...layout, [key]: value })
                      }
                    />
                  }
                  label={labels[key]}
                />
                <Select
                  size="small"
                  inputProps={{
                    'aria-label': labels[key] + ' ' + t('center.home.width'),
                  }}
                  value={layout.wide.includes(key) ? 'full' : 'half'}
                  sx={{ minWidth: 92, fontSize: 13 }}
                  onChange={(event) =>
                    setLayout({
                      ...layout,
                      wide:
                        event.target.value === 'full'
                          ? [...layout.wide, key]
                          : layout.wide.filter((id) => key !== id),
                    })
                  }
                >
                  <MenuItem value="half">{t('center.home.half')}</MenuItem>
                  <MenuItem value="full">{t('center.home.full')}</MenuItem>
                </Select>
                <IconButton
                  size="small"
                  aria-label={t('center.moveUp') + ' ' + labels[key]}
                  disabled={!index}
                  onClick={() => swap(key, active[index - 1])}
                >
                  <KeyboardArrowUpRounded />
                </IconButton>
                <IconButton
                  size="small"
                  aria-label={t('center.moveDown') + ' ' + labels[key]}
                  disabled={index === active.length - 1}
                  onClick={() => swap(key, active[index + 1])}
                >
                  <KeyboardArrowDownRounded />
                </IconButton>
              </Stack>
            ))}
          </Stack>
          <Divider />
          <Typography sx={{ fontWeight: 600 }}>
            {t('home.page.settings.pin')}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {t('home.page.settings.pinHint')}
          </Typography>
          <Stack sx={{ flexWrap: 'wrap' }} direction="row">
            {(['pinCampus', 'pinMesh'] as const).map((key) => (
              <FormControlLabel
                key={key}
                control={
                  <Checkbox
                    checked={layout[key]}
                    onChange={(_, value) =>
                      setLayout({ ...layout, [key]: value })
                    }
                  />
                }
                label={t(
                  key === 'pinCampus'
                    ? 'layout.components.navigation.tabs.campus'
                    : 'layout.components.navigation.tabs.mesh',
                )}
              />
            ))}
          </Stack>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button
          sx={{ mr: 'auto' }}
          disabled={busy}
          onClick={() => setLayout(defaults)}
        >
          {t('center.reset')}
        </Button>
        <Button disabled={busy} onClick={close}>
          {t('center.cancel')}
        </Button>
        <Button variant="contained" disabled={busy} onClick={save}>
          {t('center.save')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
