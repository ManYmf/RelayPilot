import { Box, Button, Slider, Stack, Typography } from '@mui/material'
import { useTranslation } from 'react-i18next'

import { defaultWeights, type CustomStrategy } from '@/utils/scene-plan'

export function LineWeights({
  value,
  onChange,
}: {
  value: CustomStrategy
  onChange: (next: CustomStrategy) => void
}) {
  const { t } = useTranslation()
  return (
    <Stack spacing={1.5}>
      <Typography variant="body2" color="text.secondary">
        {t('center.line.weightHint')}
      </Typography>
      {(['latency', 'jitter', 'failures'] as const).map((key) => (
        <Box key={key}>
          <Stack direction="row" sx={{ justifyContent: 'space-between' }}>
            <Typography variant="body2">
              {t(`center.line.weights.${key}`)}
            </Typography>
            <Typography variant="body2" sx={{ fontWeight: 700 }}>
              {value.custom[key]}
            </Typography>
          </Stack>
          <Box sx={{ mx: 1.2 }}>
            <Slider
              size="small"
              marks
              min={key === 'jitter' ? 0 : 1}
              max={10}
              step={1}
              value={value.custom[key]}
              aria-label={t(`center.line.weights.${key}`)}
              onChange={(_, amount) =>
                onChange({ custom: { ...value.custom, [key]: Number(amount) } })
              }
            />
          </Box>
        </Box>
      ))}
      <Button
        size="small"
        sx={{ alignSelf: 'start' }}
        onClick={() => onChange(defaultWeights)}
      >
        {t('center.reset')}
      </Button>
    </Stack>
  )
}
