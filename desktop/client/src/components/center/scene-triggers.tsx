import { AddRounded, DeleteOutlineRounded } from '@mui/icons-material'
import {
  Alert,
  Button,
  Divider,
  FormControlLabel,
  IconButton,
  MenuItem,
  Stack,
  Switch,
  TextField,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { showNotice } from '@/services/notice-service'
import { label } from '@/store/local-preferences'
import {
  allScenes,
  sceneStore,
  type Trigger,
  triggerKinds,
} from '@/store/scenes'

import { CardGrid, Panel } from './panel'

export function SceneTriggers() {
  const { t } = useTranslation()
  const data = sceneStore.useValue()
  const options = allScenes(data)
  const { triggers } = data
  const [kind, setKind] = useState<Trigger['kind']>('network')
  const [name, setName] = useState('')
  const [target, setTarget] = useState(options[0].id)
  const [automatic, setAutomatic] = useState(false)
  const network = kind === 'network' ? name.trim() : ''
  const duplicate = triggers.some(
    (item) => item.name === network && item.kind === kind,
  )
  const save = (next: Trigger[]) => {
    if (!sceneStore.update((state) => ({ ...state, triggers: next })))
      showNotice.error('center.noStorage')
    else {
      setAutomatic(false)
      setName('')
    }
  }
  return (
    <Stack spacing={1.5}>
      <Panel title={t('center.trigger.title')} hint={t('center.trigger.hint')}>
        <Stack sx={{ gap: 1.75 }}>
          <CardGrid>
            <TextField
              label={t('center.trigger.when')}
              select
              size="small"
              value={kind}
              onChange={(e) => setKind(e.target.value as Trigger['kind'])}
            >
              {triggerKinds.map((id) => (
                <MenuItem key={id} value={id}>
                  {t(`center.trigger.${id}`)}
                </MenuItem>
              ))}
            </TextField>
            {kind === 'network' && (
              <TextField
                size="small"
                label={t('center.trigger.networkName')}
                value={name}
                slotProps={{ htmlInput: { maxLength: 128 } }}
                onChange={(e) => setName(e.target.value)}
              />
            )}
            <TextField
              size="small"
              label={t('center.scenes.switch')}
              select
              value={target}
              onChange={(e) => setTarget(e.target.value)}
            >
              {options.map((scene) => (
                <MenuItem key={scene.id} value={scene.id}>
                  {scene.preset
                    ? t(`center.scene.${scene.preset}`)
                    : scene.name}
                </MenuItem>
              ))}
            </TextField>
          </CardGrid>
          <Stack
            sx={{ flexWrap: 'wrap', alignItems: 'center', gap: 1 }}
            direction="row"
          >
            <FormControlLabel
              sx={{ flex: 1, minWidth: 160 }}
              control={
                <Switch
                  checked={automatic}
                  onChange={(_, value) => setAutomatic(value)}
                />
              }
              label={t('center.trigger.auto')}
            />
            <Button
              variant="contained"
              startIcon={<AddRounded />}
              disabled={
                duplicate ||
                (kind === 'network' && !label(network, 128)) ||
                triggers.length >= 12
              }
              onClick={() =>
                save([
                  ...triggers,
                  {
                    kind,
                    scene: target,
                    enabled: true,
                    automatic,
                    name: network,
                  },
                ])
              }
            >
              {t('center.trigger.add')}
            </Button>
          </Stack>
          {duplicate && (
            <Alert severity="info">{t('center.trigger.duplicate')}</Alert>
          )}
          <Typography variant="caption" color="text.secondary">
            {t('center.trigger.details')} {t('center.trigger.limits')}
          </Typography>
        </Stack>
      </Panel>
      {!!triggers.length && (
        <Panel>
          <Stack divider={<Divider />} spacing={1}>
            {triggers.map((tr) => {
              const scene = options.find((item) => item.id === tr.scene)
              const title =
                t(`center.trigger.${tr.kind}`) +
                (tr.name ? ' · ' + tr.name : '')
              return (
                <Stack
                  sx={{ alignItems: 'center', gap: 1 }}
                  key={tr.kind + tr.name}
                  direction="row"
                >
                  <Switch
                    slotProps={{ input: { 'aria-label': title } }}
                    checked={tr.enabled}
                    onChange={(_, enabled) =>
                      save(
                        triggers.map((item) =>
                          tr === item ? { ...tr, enabled } : item,
                        ),
                      )
                    }
                  />
                  <Stack sx={{ flex: 1, minWidth: 0 }}>
                    <Typography sx={{ fontWeight: 600 }}>{title}</Typography>
                    <Typography variant="body2" color="text.secondary">
                      {scene?.preset
                        ? t(`center.scene.${scene.preset}`)
                        : scene?.name}{' '}
                      ·{' '}
                      {t(
                        tr.automatic
                          ? 'center.trigger.auto'
                          : 'center.trigger.manual',
                      )}
                    </Typography>
                  </Stack>
                  <IconButton
                    aria-label={t('center.trigger.remove')}
                    onClick={() => save(triggers.filter((item) => item !== tr))}
                  >
                    <DeleteOutlineRounded />
                  </IconButton>
                </Stack>
              )
            })}
          </Stack>
        </Panel>
      )}
      {!triggers.length && (
        <Alert severity="info">{t('center.trigger.none')}</Alert>
      )}
    </Stack>
  )
}
