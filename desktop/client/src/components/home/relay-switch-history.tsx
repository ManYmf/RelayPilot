import {
  AccessTimeRounded,
  ExpandMoreRounded,
  SwapHorizRounded,
} from '@mui/icons-material'
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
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

import type { SwitchRecord } from '@/services/bindings'
import { getRelaySwitchHistory } from '@/services/cmds'
import { useQuery } from '@/services/query-client'

const historyLimit = 100

function Evidence({ record }: { record: SwitchRecord }) {
  const { t, i18n } = useTranslation()
  const { event } = record
  const percentage = new Intl.NumberFormat(i18n.language, {
    style: 'percent',
    maximumFractionDigits: 1,
  })
  return (
    <Stack spacing={1.5}>
      <Box
        sx={{
          typography: 'body2',
          color: 'text.secondary',
          overflowWrap: 'anywhere',
        }}
      >
        {t('home.switchHistory.profile')} · {event.profileName || event.profile}
        {' / '}
        {t('home.switchHistory.group')} · {event.group}
      </Box>
      <TableContainer>
        <Table size="small" aria-label={t('home.switchHistory.details')}>
          <TableHead>
            <TableRow>
              <TableCell />
              {(['initial', 'confirm', 'failureRate'] as const).map((key) => (
                <TableCell align="right" key={key}>
                  {t(`home.switchHistory.${key}`)}
                </TableCell>
              ))}
            </TableRow>
          </TableHead>
          <TableBody>
            {(['old', 'new'] as const).map((role) => {
              const probe = role === 'old' ? event.previous : event.selected
              return (
                <TableRow key={role}>
                  <TableCell component="th" scope="row">
                    {t(`home.switchHistory.${role}`)}
                  </TableCell>
                  {[probe.initialMs, probe.confirmMs].map((value, index) => (
                    <TableCell
                      key={index === 0 ? 'initial' : 'confirm'}
                      align="right"
                    >
                      {value == null ? '—' : `${value} ms`}
                    </TableCell>
                  ))}
                  <TableCell align="right">
                    {probe.failureRate == null
                      ? '—'
                      : percentage.format(probe.failureRate)}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </TableContainer>
      <Typography variant="caption" color="text.secondary">
        {t('home.switchHistory.note')}
      </Typography>
    </Stack>
  )
}

function EventSummary({
  record,
  compact = false,
}: {
  record: SwitchRecord
  compact?: boolean
}) {
  const { t, i18n } = useTranslation()
  const date = new Date(record.timestampMs)
  return (
    <Box sx={{ flex: 1, minWidth: 0 }}>
      <Typography
        component="div"
        variant={compact ? 'body2' : 'subtitle2'}
        sx={{ fontWeight: 600, overflowWrap: 'anywhere' }}
      >
        {record.event.from}{' '}
        <Box component="span" sx={{ color: 'text.secondary' }}>
          →
        </Box>{' '}
        {record.event.to}
      </Typography>
      <Stack
        direction="row"
        spacing={1}
        sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5, mt: 0.5 }}
      >
        <Chip
          label={t(`home.switchHistory.${record.event.reason}`)}
          size="small"
          variant="outlined"
        />
        <Typography
          component="time"
          dateTime={date.toISOString()}
          variant="caption"
          color="text.secondary"
        >
          {date.toLocaleString(i18n.language)}
        </Typography>
      </Stack>
    </Box>
  )
}

export function RelaySwitchHistory() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const limit = open ? historyLimit : 1
  const { data, error, refetch } = useQuery({
    queryKey: ['relay-switch-history', limit],
    queryFn: () => getRelaySwitchHistory(limit),
    refetchInterval: 4000,
    refetchOnWindowFocus: true,
    retry: 1,
  })
  const latest = data?.records[0]
  const openHistory = () => {
    setExpanded(latest?.id ?? null)
    setOpen(true)
  }
  const closeHistory = () => setOpen(false)
  const message = error
    ? t('home.switchHistory.unavailable')
    : !data
      ? t('home.switchHistory.loading')
      : t('home.switchHistory.empty')
  return (
    <>
      <Paper
        component="section"
        variant="outlined"
        sx={{ p: { xs: 1.5, sm: 2 }, borderRadius: 2 }}
      >
        <Stack
          direction="row"
          spacing={1.5}
          sx={{ justifyContent: 'space-between', alignItems: 'center' }}
        >
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            <SwapHorizRounded color="primary" fontSize="small" />
            <Typography
              component="h2"
              variant="subtitle1"
              sx={{ fontWeight: 650 }}
            >
              {t('home.switchHistory.title')}
            </Typography>
          </Stack>
          <Button
            size="small"
            onClick={openHistory}
            startIcon={<AccessTimeRounded />}
          >
            {t('home.switchHistory.view')}
          </Button>
        </Stack>
        <Box sx={{ mt: 1 }}>
          {latest ? (
            <EventSummary record={latest} compact />
          ) : (
            <Typography color="text.secondary" variant="body2">
              {message}
            </Typography>
          )}
        </Box>
      </Paper>
      <Dialog
        open={open}
        onClose={closeHistory}
        fullWidth
        maxWidth="sm"
        aria-labelledby="relay-switch-history-title"
      >
        <DialogTitle id="relay-switch-history-title">
          {t('home.switchHistory.title')}
        </DialogTitle>
        <DialogContent dividers>
          {error && (
            <Alert
              severity="error"
              action={
                <Button color="inherit" onClick={() => void refetch()}>
                  {t('home.switchHistory.retry')}
                </Button>
              }
            >
              {t('home.switchHistory.unavailable')}
            </Alert>
          )}
          {data && !data.storageOk && (
            <Alert severity="warning" sx={{ mb: 1 }}>
              {t('home.switchHistory.pending')}
            </Alert>
          )}
          {data?.records.length ? (
            <>
              <Typography variant="caption" color="text.secondary">
                {t('home.switchHistory.historyLimit', { count: data.total })}
              </Typography>
              {data.records.map((record) => (
                <Accordion
                  key={record.id}
                  expanded={expanded === record.id}
                  disableGutters
                  elevation={0}
                  onChange={(_, next) => setExpanded(next ? record.id : null)}
                  sx={{
                    '&:before': { display: 'none' },
                    borderBottom: 1,
                    borderColor: 'divider',
                  }}
                >
                  <AccordionSummary
                    expandIcon={<ExpandMoreRounded />}
                    sx={{ px: 0 }}
                  >
                    <EventSummary record={record} />
                  </AccordionSummary>
                  <AccordionDetails sx={{ px: 0 }}>
                    <Evidence record={record} />
                  </AccordionDetails>
                </Accordion>
              ))}
            </>
          ) : (
            !error && (
              <Typography color="text.secondary" variant="body2">
                {message}
              </Typography>
            )
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={closeHistory}>
            {t('home.switchHistory.close')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
