import { CheckCircleRounded, TuneRounded } from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  ButtonBase,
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
import { useNavigate } from 'react-router'

import { BasePage } from '@/components/base'
import { LineWeights } from '@/components/center/line-weights'
import { CardGrid, Panel } from '@/components/center/panel'
import { RelaySwitchHistory } from '@/components/home/relay-switch-history'
import { useProfiles } from '@/hooks/use-profiles'
import { useVisibility } from '@/hooks/use-visibility'
import { getRelayMonitorStatus } from '@/services/cmds'
import { useQuery } from '@/services/query-client'
import { requestScene } from '@/store/scenes'
import {
  defaultWeights,
  strategyId,
  type CustomStrategy,
  strategies,
  unchanged,
} from '@/utils/scene-plan'

import { navigationItems } from './_navigation-meta'

export default function StrategyPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { current } = useProfiles()
  const [weights, setWeights] = useState<CustomStrategy>()
  const visible = useVisibility()
  const { data, error, isPending } = useQuery({
    queryKey: 'relaypilot-line',
    queryFn: getRelayMonitorStatus,
    retry: 1,
    enabled: visible,
    refetchOnWindowFocus: true,
    refetchInterval: current?.smart_group ? 4000 : false,
  })
  const active =
    data &&
    data.profileUid === current?.uid &&
    data.group === current.smart_group
  const line = active && data.stage === 'monitoring' ? data.quality : null
  const ms = (n: number | null) => (n == null ? '—' : n + ' ms')
  return (
    <BasePage
      title={t(navigationItems.strategy.label)}
      contentStyle={{ padding: '4px 8px 14px' }}
      header={
        <Button
          size="small"
          startIcon={<TuneRounded />}
          onClick={() => navigate('/proxies')}
        >
          {t('home.relay.manage')}
        </Button>
      }
    >
      <Stack spacing={1.5}>
        <Panel
          title={t('center.line.summary')}
          action={
            <Typography variant="body2" color="text.secondary">
              {current?.name}
            </Typography>
          }
        >
          {isPending ? (
            <LinearProgress />
          ) : error ? (
            <Alert severity="warning">{t('center.fetchError')}</Alert>
          ) : !current?.smart_group ? (
            <Alert severity="info">{t('center.line.noGroup')}</Alert>
          ) : !line ? (
            <Typography variant="body2">{t('center.line.waiting')}</Typography>
          ) : (
            <>
              <Typography variant="body2" sx={{ fontWeight: 650 }}>
                {data?.group} · {data?.node}
              </Typography>
              <Box
                sx={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit,minmax(115px,1fr))',
                  gap: 1.5,
                  my: 2,
                }}
              >
                {(
                  [
                    ['cost', line.cost ?? '—'],
                    ['median', ms(line.medianMs)],
                    ['jitterLabel', ms(line.jitterMs)],
                    [
                      'misses',
                      line.failureRate == null
                        ? '—'
                        : (line.failureRate * 100).toFixed(1) + '%',
                    ],
                  ] as const
                ).map(([key, value]) => (
                  <Box
                    key={key}
                    sx={{
                      bgcolor: 'action.hover',
                      px: 1.5,
                      py: 1.2,
                      borderRadius: 2,
                    }}
                  >
                    <Typography variant="caption" color="text.secondary">
                      {t(`center.line.${key}`)}
                    </Typography>
                    <Typography
                      sx={{
                        fontWeight: 700,
                        fontSize: 20,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {value}
                    </Typography>
                  </Box>
                ))}
              </Box>
              {line.cost === null && (
                <Alert severity="warning">{t('center.line.unavailable')}</Alert>
              )}
              <Typography variant="caption" color="text.secondary">
                {t('center.line.explain', {
                  count: line.samples,
                  interval: data?.surveySeconds ?? '—',
                })}
              </Typography>
            </>
          )}
        </Panel>
        <Panel title={t('center.line.strategy')} hint={t('center.line.hint')}>
          <CardGrid>
            {[...strategies, 'custom' as const].map((strategy) => {
              const selected =
                !!data && !error && strategy === strategyId(data.strategy)
              return (
                <ButtonBase
                  key={strategy}
                  aria-pressed={selected}
                  onClick={() => {
                    if (strategy === 'custom') {
                      setWeights(
                        data && typeof data.strategy === 'object'
                          ? data.strategy
                          : defaultWeights,
                      )
                      return
                    }
                    requestScene({
                      type: 'strategy',
                      change: { ...unchanged, strategy },
                    })
                  }}
                  sx={{
                    border: '1px solid',
                    borderColor: selected ? 'primary.main' : 'divider',
                    borderRadius: 2,
                    p: 1.75,
                    textAlign: 'start',
                    flexDirection: 'column',
                    alignItems: 'stretch',
                    justifyContent: 'flex-start',
                    gap: 0.8,
                    bgcolor: selected ? 'action.selected' : undefined,
                    '&:hover': { bgcolor: 'action.hover' },
                  }}
                >
                  <Stack
                    direction="row"
                    sx={{ justifyContent: 'space-between', gap: 1 }}
                  >
                    <Typography sx={{ fontWeight: 650 }}>
                      {t(`center.strategy.${strategy}`)}
                    </Typography>
                    {selected && (
                      <CheckCircleRounded
                        fontSize="small"
                        color="primary"
                        titleAccess={t('center.line.selected')}
                      />
                    )}
                  </Stack>
                  <Typography variant="body2" color="text.secondary">
                    {strategy === 'custom' &&
                    selected &&
                    data &&
                    typeof data.strategy === 'object'
                      ? t('center.line.weightSummary', data.strategy.custom)
                      : t(`center.line.${strategy}`)}
                  </Typography>
                </ButtonBase>
              )
            })}
          </CardGrid>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 2 }}>
            {t('center.line.method')}
          </Typography>
        </Panel>
        <RelaySwitchHistory />
        {weights && (
          <Dialog
            open
            fullWidth
            maxWidth="xs"
            onClose={() => setWeights(undefined)}
          >
            <DialogTitle>{t('center.strategy.custom')}</DialogTitle>
            <DialogContent>
              <LineWeights value={weights} onChange={setWeights} />
            </DialogContent>
            <DialogActions>
              <Button onClick={() => setWeights(undefined)}>
                {t('center.cancel')}
              </Button>
              <Button
                variant="contained"
                onClick={() => {
                  if (
                    requestScene({
                      type: 'strategy',
                      change: { ...unchanged, strategy: weights },
                    })
                  )
                    setWeights(undefined)
                }}
              >
                {t('center.preview')}
              </Button>
            </DialogActions>
          </Dialog>
        )}
      </Stack>
    </BasePage>
  )
}
