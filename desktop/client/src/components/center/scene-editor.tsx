import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { NetworkChange } from '@/services/bindings'
import { showNotice } from '@/services/notice-service'
import { label } from '@/store/local-preferences'
import { allScenes, sceneStore } from '@/store/scenes'
import {
  defaultWeights,
  fields,
  strategyId,
  modes,
  type Scene,
  strategies,
  unchanged,
} from '@/utils/scene-plan'

import { LineWeights } from './line-weights'

export function SceneEditor({
  base,
  close,
}: {
  base: Scene | null
  close: () => void
}) {
  const { t } = useTranslation()
  const data = sceneStore.useValue()
  const editing = base && !base.preset
  const [name, setName] = useState(editing ? base.name : '')
  const [change, setChange] = useState<NetworkChange>(base?.change ?? unchanged)
  const valid =
    label(name.trim()) &&
    fields.some((key) => change[key] !== null) &&
    !allScenes(data).some(
      (scene) =>
        scene !== base &&
        (scene.preset
          ? t(`center.scene.${scene.preset}`)
          : scene.name
        ).toLowerCase() === name.trim().toLowerCase(),
    )
  const save = () => {
    const scene: Scene = {
      id: editing ? base.id : crypto.randomUUID(),
      name: name.trim(),
      change,
    }
    const ok = sceneStore.update((prev) => ({
      ...prev,
      custom: editing
        ? prev.custom.map((s) => (s === base ? scene : s))
        : [...prev.custom, scene],
      // Changing the meaning of a scene revokes approval for unattended changes.
      triggers: editing
        ? prev.triggers.map((tr) =>
            tr.scene === scene.id ? { ...tr, automatic: false } : tr,
          )
        : prev.triggers,
      last: prev.last === scene.id ? null : prev.last,
    }))
    if (ok) close()
    else showNotice.error('center.noStorage')
  }
  return (
    <Dialog open fullWidth maxWidth="xs" onClose={close}>
      <DialogTitle>
        {editing ? t('center.edit') : t('center.scenes.new')}
      </DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 2, pt: 0.75 }}>
          <TextField
            size="small"
            label={t('center.name')}
            value={name}
            slotProps={{ htmlInput: { maxLength: 48 } }}
            onChange={(e) => setName(e.target.value)}
            error={!!name && !valid}
            helperText={
              !valid ? t('center.scenes.invalid') : t('center.scenes.only')
            }
          />
          {fields.map((key) => (
            <TextField
              select
              fullWidth
              key={key}
              size="small"
              label={t(`center.field.${key}`)}
              value={
                key === 'strategy' && change.strategy
                  ? strategyId(change.strategy)
                  : String(change[key] ?? 'keep')
              }
              onChange={(e) => {
                const v = e.target.value
                setChange({
                  ...change,
                  [key]:
                    v === 'custom'
                      ? defaultWeights
                      : v === 'keep'
                        ? null
                        : v === 'true'
                          ? true
                          : v === 'false'
                            ? false
                            : v,
                })
              }}
            >
              <MenuItem value="keep">{t('center.keep')}</MenuItem>
              {key === 'mode'
                ? modes.map((mode) => (
                    <MenuItem key={mode} value={mode}>
                      {t(`center.mode.${mode}`)}
                    </MenuItem>
                  ))
                : key === 'strategy'
                  ? [...strategies, 'custom' as const].map((id) => (
                      <MenuItem key={id} value={id}>
                        {t(`center.strategy.${id}`)}
                      </MenuItem>
                    ))
                  : [
                      <MenuItem key="yes" value="true">
                        {t('center.on')}
                      </MenuItem>,
                      <MenuItem key="no" value="false">
                        {t('center.off')}
                      </MenuItem>,
                    ]}
            </TextField>
          ))}
          {change.strategy && typeof change.strategy === 'object' && (
            <LineWeights
              value={change.strategy}
              onChange={(strategy) => setChange({ ...change, strategy })}
            />
          )}
          <Typography variant="caption" color="text.secondary">
            {t('center.scenes.campus')}
          </Typography>
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>{t('center.cancel')}</Button>
        <Button variant="contained" disabled={!valid} onClick={save}>
          {t('center.save')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
