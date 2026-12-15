import {
  Alert,
  Box,
  Button,
  ButtonGroup,
  Chip,
  CircularProgress,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useQuery } from '@/services/query-client'
import { getSiteUsage, type UsagePeriod } from '@/services/relay-site-usage'
import parseTraffic from '@/utils/parse-traffic'

const pageSize = 50
const formatBytes = (n?: number | null) =>
  n == null ? '—' : parseTraffic(n).join(' ')

export function SiteUsagePanel() {
  const { t } = useTranslation()
  const [period, setPeriod] = useState<UsagePeriod>('month')
  const [offset, setOffset] = useState(0)
  const { data, error, isPending, refetch } = useQuery({
    queryKey: ['relay-site-usage', period, offset],
    queryFn: () => getSiteUsage(period, offset),
    refetchInterval: 5_000,
    retry: 1,
  })
  // A month rollover can invalidate the current page. Reconcile before
  // rendering it so the table never shows an out-of-range row count.
  if (data && offset > 0 && offset >= data.total) setOffset(0)
  return (
    <Box sx={{ overflow: 'auto', flex: 1, minWidth: 0, px: 2, pb: 2 }}>
      <Stack
        direction="row"
        spacing={2}
        sx={{ my: 2, alignItems: 'center', flexWrap: 'wrap', rowGap: 1 }}
      >
        <ButtonGroup size="small" aria-label={t('connections.usage.period')}>
          {(['month', 'lifetime'] as const).map((p) => (
            <Button
              key={p}
              variant={period === p ? 'contained' : 'outlined'}
              aria-pressed={period === p}
              onClick={() => {
                setPeriod(p)
                setOffset(0)
              }}
            >
              {t(`connections.usage.${p}`)}
            </Button>
          ))}
        </ButtonGroup>
        {data && (
          <Typography variant="body2" color="text.secondary">
            {period === 'month' && data.month + ' · '}
            {t('shared.labels.uploaded')}{' '}
            {formatBytes(data[`${period}_upload`])}
            {' · '}
            {t('shared.labels.downloaded')}{' '}
            {formatBytes(data[`${period}_download`])}
          </Typography>
        )}
      </Stack>
      {Boolean(error) && (
        <Alert
          severity="error"
          action={
            <Button color="inherit" onClick={() => void refetch()}>
              {t('connections.usage.retry')}
            </Button>
          }
        >
          {t('connections.usage.readError')}
        </Alert>
      )}
      {isPending && (
        <CircularProgress size={24} aria-label={t('connections.usage.title')} />
      )}
      {data && (
        <>
          {data.meter !== 'ok' && (
            <Alert severity="info" sx={{ mb: 1.5 }}>
              {t(`connections.usage.${data.meter}`)}
            </Alert>
          )}
          {data.total === 0 ? (
            <Typography color="text.secondary" sx={{ py: 4 }}>
              {t('connections.usage.empty')}
            </Typography>
          ) : (
            <>
              <TableContainer component={Paper} variant="outlined">
                <Table size="small" aria-label={t('connections.usage.title')}>
                  <TableHead>
                    <TableRow>
                      {(
                        [
                          'site',
                          'directUp',
                          'directDown',
                          'proxyUp',
                          'proxyDown',
                          'visits',
                        ] as const
                      ).map((col) => (
                        <TableCell
                          key={col}
                          align={col === 'site' ? 'left' : 'right'}
                          sx={{ whiteSpace: 'nowrap' }}
                        >
                          {t(`connections.usage.${col}`)}
                        </TableCell>
                      ))}
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {data.rows.map((row) => (
                      <TableRow hover key={row.site}>
                        <TableCell
                          component="th"
                          scope="row"
                          title={row.site}
                          sx={{
                            minWidth: 136,
                            maxWidth: 225,
                            overflow: 'hidden',
                            whiteSpace: 'nowrap',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {row.site}
                        </TableCell>
                        {(
                          [
                            'direct_up',
                            'direct_down',
                            'proxy_up',
                            'proxy_down',
                          ] as const
                        ).map((col) => (
                          <TableCell
                            align="right"
                            key={col}
                            sx={{
                              whiteSpace: 'nowrap',
                              fontVariantNumeric: 'tabular-nums',
                            }}
                          >
                            {formatBytes(row[col])}
                          </TableCell>
                        ))}
                        <TableCell align="right">{row.count}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
              <Stack
                direction="row"
                spacing={1}
                sx={{ mt: 1, justifyContent: 'flex-end', alignItems: 'center' }}
              >
                <Chip
                  size="small"
                  variant="outlined"
                  label={`${offset + 1}–${offset + data.rows.length} / ${data.total}`}
                />
                <Button
                  size="small"
                  disabled={offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - pageSize))}
                >
                  {t('connections.usage.previous')}
                </Button>
                <Button
                  size="small"
                  disabled={offset + pageSize >= data.total}
                  onClick={() => setOffset(offset + pageSize)}
                >
                  {t('connections.usage.next')}
                </Button>
              </Stack>
            </>
          )}
        </>
      )}
    </Box>
  )
}
