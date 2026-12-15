import {
  AssignmentOutlined,
  FactCheckOutlined,
  HealthAndSafetyOutlined,
} from '@mui/icons-material'
import { Button, ButtonBase, Stack, Typography } from '@mui/material'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { Panel } from '@/components/center/panel'
import { useRecentObservation } from '@/hooks/use-recent-observation'
import { useDiagnosis } from '@/store/diagnostics'
import { useTasks } from '@/store/tasks'

export function HealthCard() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { report, running, stale, failed } = useDiagnosis()
  const fresh = useRecentObservation(report ? report.time / 1000 : undefined)
  const tasks = useTasks()
  const pending = tasks.filter((task) => task.finishedAt === undefined).length
  const issues = tasks.filter(
    (task) =>
      task.finishedAt !== undefined &&
      !['completed', 'upToDate', 'cancelled'].includes(task.status),
  ).length
  const warning = report?.rows.some(
    (row) => row.state === 'attention' || row.state === 'unknown',
  )
  const previous = stale || !fresh
  const title = running
    ? t('center.diagnostic.run')
    : failed
      ? t('center.fetchError')
      : !report
        ? t('center.home.unchecked')
        : previous
          ? t('center.diagnostic.stale')
          : warning
            ? t('center.home.attention')
            : t('center.home.summary')
  return (
    <Panel
      title={t('center.home.health')}
      action={
        <Button size="small" onClick={() => navigate('/diagnostics')}>
          {t('center.home.check')}
        </Button>
      }
    >
      <Stack spacing={1.5}>
        <Stack direction="row" sx={{ alignItems: 'center', gap: 1.2 }}>
          {warning && !previous ? (
            <HealthAndSafetyOutlined color="warning" />
          ) : (
            <FactCheckOutlined
              color={report && !previous ? 'success' : 'action'}
            />
          )}
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {title}
          </Typography>
        </Stack>
        <ButtonBase
          sx={{
            borderRadius: 1.5,
            color: 'text.secondary',
            gap: 1.25,
            p: 0.75,
            justifyContent: 'flex-start',
            typography: 'body2',
            '&:hover': { bgcolor: 'action.hover' },
          }}
          onClick={() => navigate('/tasks')}
        >
          <AssignmentOutlined fontSize="small" />
          {pending
            ? t('center.home.jobs', { count: pending })
            : issues
              ? t('center.home.errors', { count: issues })
              : t('center.home.idle')}
        </ButtonBase>
      </Stack>
    </Panel>
  )
}
