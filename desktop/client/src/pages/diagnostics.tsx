import {
  ContentCopyRounded,
  FileDownloadOutlined,
  HistoryRounded,
  PlayArrowRounded,
} from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  Chip,
  Divider,
  LinearProgress,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { BasePage } from '@/components/base'
import { NetworkPath } from '@/components/center/network-path'
import { Panel } from '@/components/center/panel'
import { useRecentObservation } from '@/hooks/use-recent-observation'
import { copyReport, diagnose, saveReport } from '@/services/diagnostics'
import { showNotice } from '@/services/notice-service'
import { useDiagnosis } from '@/store/diagnostics'
import { requestScene } from '@/store/scenes'
import { type CheckRow, dnsHost, type Report } from '@/utils/network-report'
import { unchanged } from '@/utils/scene-plan'

import { navigationItems } from './_navigation-meta'

const sections = {
  core: 'settings',
  profile: 'profiles',
  proxy: 'settings',
  tun: 'settings',
  campus: 'campus',
  mesh: 'mesh',
  components: 'components',
  routing: 'rules',
  peer: 'mesh',
} as const
const colors = {
  ok: 'success',
  unknown: 'info',
  attention: 'warning',
  off: 'default',
} as const

function Row({
  item,
  stale,
  report,
}: {
  item: CheckRow
  stale: boolean
  report: Report
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const page =
    item.check === 'network' || item.check === 'dns'
      ? null
      : sections[item.check]
  const { repair } = item
  return (
    <Stack
      direction="row"
      sx={{ alignItems: 'center', flexWrap: 'wrap', gap: 1.5 }}
    >
      <Chip
        variant="outlined"
        size="small"
        color={colors[item.state]}
        label={t(`center.level.${item.state}`)}
        sx={{ minWidth: 72 }}
      />
      <Box sx={{ flex: 1, minWidth: 150 }}>
        <Typography variant="body2" sx={{ fontWeight: 650 }}>
          {t(`center.check.${item.check}`)}
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {t(`center.reason.${item.reason}`)}
          {item.families && ' · ' + item.families + ' · ' + item.ms + ' ms'}
        </Typography>
        {repair === 'tunOff' && (
          <Typography variant="caption" color="text.secondary">
            {t('center.diagnostic.tunHint')}
          </Typography>
        )}
      </Box>
      {repair && (
        <Button
          size="small"
          disabled={stale}
          variant="outlined"
          onClick={() =>
            requestScene({
              type: 'repair',
              report,
              change:
                repair === 'tunOff'
                  ? { ...unchanged, tun: false }
                  : { ...unchanged, proxy: repair === 'proxyOn' },
            })
          }
        >
          {t(`center.diagnostic.fix.${repair}`)}
        </Button>
      )}
      {page && ['unknown', 'attention'].includes(item.state) && (
        <Button
          size="small"
          onClick={() => navigate(navigationItems[page].path)}
        >
          {t(navigationItems[page].label)}
        </Button>
      )}
    </Stack>
  )
}

export default function DiagnosticsPage() {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const [target, setTarget] = useState<'local' | 'dns' | 'peer'>('local')
  const [domain, setDomain] = useState('')
  const { running, report, failed, stale } = useDiagnosis()
  const fresh = useRecentObservation(report ? report.time / 1000 : undefined)
  const [exporting, setExporting] = useState(false)
  const attention =
    report?.rows.filter(
      (row) => row.state === 'attention' || row.state === 'unknown',
    ).length ?? 0
  const invalid = target === 'dns' && !dnsHost(domain)
  const exportFile = async () => {
    if (!report) return
    setExporting(true)
    try {
      const result = await saveReport(report)
      if (result.ok && result.value) showNotice.success('center.done')
    } catch {
      showNotice.error('center.diagnostic.exportError')
    } finally {
      setExporting(false)
    }
  }
  return (
    <BasePage
      title={t(navigationItems.diagnostics.label)}
      header={
        <Button
          size="small"
          startIcon={<HistoryRounded />}
          onClick={() => navigate('/scenes?tab=history')}
        >
          {t('center.diagnostic.snapshot')}
        </Button>
      }
      contentStyle={{ padding: '4px 8px 16px', boxSizing: 'border-box' }}
    >
      <Stack spacing={1.5}>
        <NetworkPath />
        <Panel>
          <Stack spacing={1.5}>
            <Stack
              component="form"
              direction="row"
              sx={{ alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}
              onSubmit={(event) => {
                event.preventDefault()
                if (!invalid && !running)
                  void diagnose(
                    target === 'dns'
                      ? { kind: target, host: domain }
                      : { kind: target },
                  )
              }}
            >
              <TextField
                size="small"
                select
                disabled={running}
                label={t('center.diagnostic.target')}
                sx={{ flex: '1 1 180px' }}
                value={target}
                onChange={(event) =>
                  setTarget(event.target.value as typeof target)
                }
              >
                {(['local', 'dns', 'peer'] as const).map((id) => (
                  <MenuItem key={id} value={id}>
                    {t(`center.diagnostic.${id}`)}
                  </MenuItem>
                ))}
              </TextField>
              {target === 'dns' && (
                <TextField
                  size="small"
                  disabled={running}
                  sx={{ flex: '2 1 200px' }}
                  label={t('center.diagnostic.domain')}
                  placeholder="example.org"
                  value={domain}
                  error={!!domain && invalid}
                  onChange={(event) => setDomain(event.target.value)}
                />
              )}
              <Button
                type="submit"
                variant="contained"
                disabled={running || invalid}
                startIcon={<PlayArrowRounded />}
              >
                {t('center.diagnostic.check')}
              </Button>
            </Stack>
            <Typography variant="body2" color="text.secondary">
              {t('center.diagnostic.targetHint')}
            </Typography>
          </Stack>
        </Panel>
        {running && (
          <Stack spacing={1}>
            <LinearProgress />
            <Typography variant="body2">
              {t('center.diagnostic.run')}
            </Typography>
          </Stack>
        )}
        {failed && <Alert severity="error">{t('center.fetchError')}</Alert>}
        {!report && !running && !failed && (
          <Alert severity="info">{t('center.diagnostic.noData')}</Alert>
        )}
        {report && (
          <Panel
            title={t('center.diagnostic.report')}
            action={
              <Chip
                size="small"
                color={attention || stale || !fresh ? 'warning' : 'success'}
                variant="outlined"
                label={
                  attention
                    ? t('center.diagnostic.count', { count: attention })
                    : t('center.home.summary')
                }
              />
            }
            hint={new Date(report.time).toLocaleString(i18n.language)}
          >
            <Stack spacing={1.5} divider={<Divider />}>
              {(!fresh || stale) && (
                <Alert severity="info">{t('center.diagnostic.stale')}</Alert>
              )}
              {report.rows.map((row) => (
                <Row
                  key={row.check}
                  item={row}
                  report={report}
                  stale={!fresh || !!stale}
                />
              ))}
              <Stack spacing={1}>
                <Stack direction="row" sx={{ flexWrap: 'wrap', gap: 1 }}>
                  <Button
                    variant="outlined"
                    startIcon={<FileDownloadOutlined />}
                    onClick={exportFile}
                    disabled={exporting}
                  >
                    {t('center.diagnostic.export')}
                  </Button>
                  <Button
                    startIcon={<ContentCopyRounded />}
                    onClick={() =>
                      void copyReport(report).catch(() =>
                        showNotice.error('center.diagnostic.exportError'),
                      )
                    }
                  >
                    {t('center.diagnostic.copy')}
                  </Button>
                </Stack>
                <Typography variant="caption" color="text.secondary">
                  {t('center.diagnostic.privacy')}
                </Typography>
              </Stack>
            </Stack>
          </Panel>
        )}
      </Stack>
    </BasePage>
  )
}
