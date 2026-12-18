import { TerminalRounded } from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  LinearProgress,
  Paper,
  Stack,
  TextField,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { TaskCenterButton } from '@/components/shared/task-center-button'
import type { MeshSetupStatus, MeshSnapshot } from '@/services/bindings'

import type { useMeshSetup } from './use-mesh-setup'

type SetupProps = {
  snapshot: MeshSnapshot
  stale: boolean
  setup: ReturnType<typeof useMeshSetup>
}

export function ManagedSsh({ snapshot, stale, setup }: SetupProps) {
  const { t } = useTranslation()
  if (!snapshot.managed) return null
  const { peerId, pairedSsh, recovery, identity, state, sshServer } = snapshot
  const verified = !stale && state === 'running' && snapshot.route === 'ok'
  const peer = verified
    ? snapshot.peers.find((item) => item.id === peerId)
    : undefined
  const configured = recovery === 'running' || recovery === 'stopped'
  const inactive = setup.busy || setup.inProgress || !setup.initialized
  const canConnect =
    !stale &&
    !inactive &&
    !!identity &&
    !snapshot.exitNode &&
    !snapshot.needsIsolation &&
    (state === 'running' || state === 'stopped' || state === 'starting')
  const receive =
    recovery === 'unknown' || stale
      ? 'unknown'
      : !configured
        ? sshServer === 'running'
          ? 'manual'
          : 'off'
        : recovery === 'stopped' ||
            (state === 'running' && !snapshot.unattended)
          ? 'attention'
          : !verified || sshServer !== 'running'
            ? 'waiting'
            : 'ready'
  return (
    <Paper variant="outlined" sx={{ p: 2, borderRadius: 2 }}>
      {pairedSsh && peerId && (
        <Stack
          direction="row"
          sx={{
            gap: 1.5,
            flexWrap: 'wrap',
            alignItems: 'center',
            pb: 1.75,
            mb: 1.75,
            borderBottom: 1,
            borderColor: 'divider',
          }}
        >
          <Box sx={{ flex: '1 1 210px', minWidth: 0 }}>
            <Stack
              direction="row"
              sx={{ gap: 1, alignItems: 'center', flexWrap: 'wrap' }}
            >
              <Typography variant="subtitle1" sx={{ fontWeight: 650 }}>
                {peer?.name ?? t('connections.mesh.trusted')}
              </Typography>
              <Chip
                size="small"
                variant="outlined"
                color={peer?.online ? 'primary' : 'default'}
                label={t(
                  !peer
                    ? 'connections.mesh.unknown'
                    : peer.online
                      ? 'connections.mesh.online'
                      : 'connections.mesh.disconnected',
                )}
              />
            </Stack>
            <Typography variant="body2" color="text.secondary">
              {t(
                peer && !peer.online && state === 'running'
                  ? 'connections.mesh.pairing.peerOffline'
                  : 'connections.mesh.pairing.connectHint',
              )}
            </Typography>
          </Box>
          <Button
            variant="contained"
            startIcon={<TerminalRounded />}
            disabled={!canConnect}
            onClick={() =>
              void setup.run('connectSsh', peerId, null, null, identity)
            }
          >
            {t('connections.mesh.pairing.connectSsh')}
          </Button>
        </Stack>
      )}
      <Stack
        direction="row"
        sx={{ gap: 1, flexWrap: 'wrap', alignItems: 'center' }}
      >
        <Box sx={{ flex: '1 1 205px' }}>
          <Typography variant="subtitle2" sx={{ fontWeight: 650 }}>
            {t('connections.mesh.pairing.managed')}
          </Typography>
          <Typography
            variant="body2"
            color={receive === 'attention' ? 'warning.main' : 'text.secondary'}
          >
            {t(
              pairedSsh
                ? `connections.mesh.pairing.receive.${receive}`
                : 'connections.mesh.pairing.incomplete',
            )}
          </Typography>
        </Box>
        {pairedSsh && peerId && !configured && (
          <Button
            variant="outlined"
            size="small"
            disabled={!canConnect || recovery === 'unknown'}
            onClick={() =>
              setup.setRequest({ action: 'enableRecovery', peerId, identity })
            }
          >
            {t('connections.mesh.pairing.enableRecovery')}
          </Button>
        )}
        {configured && (
          <Button
            size="small"
            disabled={inactive}
            onClick={() => setup.setRequest({ action: 'disableRecovery' })}
          >
            {t('connections.mesh.pairing.disableRecovery')}
          </Button>
        )}
        {sshServer === 'stopped' &&
          (!configured || receive === 'attention') && (
            <Button
              size="small"
              disabled={inactive || stale || state !== 'running'}
              onClick={() => setup.setRequest({ action: 'start' })}
            >
              {t('connections.mesh.pairing.start')}
            </Button>
          )}
        <Button
          color="error"
          size="small"
          disabled={inactive}
          onClick={() => setup.setRequest({ action: 'undo' })}
        >
          {t('connections.mesh.pairing.undo')}
        </Button>
      </Stack>
    </Paper>
  )
}

function SetupProgress({ status }: { status: MeshSetupStatus }) {
  const { t } = useTranslation()
  const { phase, percent, elapsedSecs, stage } = status
  const downloading = phase === 'standalone' && percent != null
  const title = downloading
    ? t('connections.mesh.pairing.downloading')
    : phase
      ? t(`connections.mesh.pairing.phase.${phase}`)
      : t(
          stage === 'applying'
            ? 'connections.mesh.pairing.applying'
            : 'connections.mesh.pairing.preparing',
        )
  const elapsed = [Math.floor(elapsedSecs / 60), elapsedSecs % 60]
    .map((value) => String(value).padStart(2, '0'))
    .join(':')
  const windowsInstall = phase === 'client' || phase === 'server'
  return (
    <Stack spacing={1}>
      <Typography variant="subtitle2">{title}</Typography>
      {percent != null && (
        <LinearProgress
          aria-label={title}
          variant="determinate"
          value={percent}
          sx={{ height: 6, borderRadius: 1 }}
        />
      )}
      <Stack
        direction="row"
        sx={{
          flexWrap: 'wrap',
          gap: 1,
          justifyContent: 'space-between',
          color: 'text.secondary',
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        <Typography variant="caption" aria-live="off">
          {t('connections.mesh.pairing.elapsed', { elapsed })}
        </Typography>
        {percent != null && (
          <Typography variant="caption" color="text.primary">
            {t(
              downloading
                ? 'connections.mesh.pairing.downloadPercent'
                : 'connections.mesh.pairing.percent',
              { percent },
            )}
          </Typography>
        )}
      </Stack>
      {windowsInstall && (
        <Typography variant="body2" color="text.secondary">
          {t(
            percent == null
              ? 'connections.mesh.pairing.noPercent'
              : 'connections.mesh.pairing.windowsProgress',
          )}
        </Typography>
      )}
    </Stack>
  )
}

export function MeshSetupDialog({
  snapshot,
  stale,
  setup,
}: {
  snapshot: MeshSnapshot
  stale: boolean
  setup: ReturnType<typeof useMeshSetup>
}) {
  const { t } = useTranslation()
  const { request, status, busy, run, close, pollError } = setup
  const [user, setUser] = useState(snapshot.localUser.toLowerCase())
  const [standalone, setStandalone] = useState(false)
  const [recover, setRecover] = useState(true)
  const serverMissing = snapshot.sshServer === 'missing'
  const label = status?.operation ?? request?.action ?? 'managed'
  const connecting = label === 'connectSsh'
  const peerId =
    request?.action === 'pair'
      ? request.peer.id
      : request?.action === 'enableRecovery'
        ? request.peerId
        : status?.peerId
  const current =
    !snapshot.pairedSsh || (!stale && snapshot.route === 'ok')
      ? snapshot.peers.find((peer) => peer.id === peerId)
      : undefined
  const peer = current ?? (request?.action === 'pair' ? request.peer : null)
  const validUser = /^[a-z0-9_][a-z0-9._-]{0,19}$/.test(user)
  const canPair =
    !stale &&
    snapshot.state === 'running' &&
    !!current?.online &&
    !snapshot.exitNode &&
    !snapshot.needsIsolation &&
    !snapshot.managed
  const stage = setup.cancelling ? 'cancelling' : status?.stage
  const { inProgress } = setup
  const sourceMissing =
    stage === 'error' &&
    /0x800f(?:081f|0906|0915|0954)\b/i.test(status?.error ?? '')
  const offerStandalone =
    sourceMissing &&
    serverMissing &&
    /OpenSSH\.Server/i.test(status?.error ?? '')
  const canCancel =
    stage === 'waiting' ||
    stage === 'verify' ||
    stage === 'confirming' ||
    stage === 'connecting'
  const canConfirm =
    !!status?.peerId &&
    status.peerId === peerId &&
    !!status.remoteUser &&
    /^[0-9]{8}$/.test(status.code ?? '') &&
    !pollError &&
    !snapshot.exitNode &&
    !snapshot.needsIsolation &&
    !stale &&
    !!current?.online &&
    snapshot.state === 'running'
  const canClose = !busy && !inProgress
  return (
    <Dialog open maxWidth="xs" fullWidth onClose={canClose ? close : undefined}>
      <DialogTitle>{t(`connections.mesh.pairing.${label}`)}</DialogTitle>
      <DialogContent>
        <Stack
          spacing={2}
          sx={{ pt: 0.5, overflowWrap: 'anywhere' }}
          aria-live="polite"
        >
          {peer && (
            <Box>
              <Typography variant="subtitle2">{peer.name}</Typography>
              <Typography variant="body2" color="text.secondary">
                {[peer.ips.find((ip) => !ip.includes(':')), peer.id]
                  .filter(Boolean)
                  .join(' · ')}
              </Typography>
            </Box>
          )}
          {!status && request?.action === 'pair' && (
            <>
              <TextField
                size="small"
                label={t('connections.mesh.pairing.localUser')}
                helperText={t(
                  validUser
                    ? 'connections.mesh.pairing.userHint'
                    : 'connections.mesh.pairing.invalidUser',
                )}
                value={user}
                disabled={busy}
                error={!validUser}
                autoComplete="off"
                onChange={(event) => setUser(event.target.value.toLowerCase())}
              />
              <Typography variant="body2">
                {t('connections.mesh.pairing.permissions')}
              </Typography>
              <Box>
                <FormControlLabel
                  control={
                    <Checkbox
                      checked={recover}
                      disabled={busy}
                      size="small"
                      onChange={(event) => setRecover(event.target.checked)}
                    />
                  }
                  label={t('connections.mesh.pairing.enableRecovery')}
                />
                {recover && (
                  <Typography variant="body2" color="text.secondary">
                    {t('connections.mesh.pairing.enableHint')}
                  </Typography>
                )}
              </Box>
              {(serverMissing || standalone) && (
                <Box>
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={standalone}
                        disabled={busy}
                        onChange={(event) =>
                          setStandalone(event.target.checked)
                        }
                        size="small"
                      />
                    }
                    label={t('connections.mesh.pairing.standalone')}
                  />
                  {standalone && (
                    <Typography
                      variant="body2"
                      color={serverMissing ? 'text.secondary' : 'error'}
                    >
                      {t(
                        serverMissing
                          ? 'connections.mesh.pairing.standaloneHint'
                          : 'connections.mesh.pairing.serverDetected',
                      )}
                    </Typography>
                  )}
                </Box>
              )}
              <Alert severity={canPair ? 'info' : 'warning'}>
                {t(
                  canPair
                    ? 'connections.mesh.pairing.pairHint'
                    : 'connections.mesh.pairing.unavailable',
                )}
              </Alert>
            </>
          )}
          {!status && request?.action !== 'pair' && (
            <Alert severity={label === 'undo' ? 'warning' : 'info'}>
              {t(
                label === 'undo'
                  ? 'connections.mesh.pairing.undoHint'
                  : label === 'enableRecovery'
                    ? 'connections.mesh.pairing.enableHint'
                    : label === 'disableRecovery'
                      ? 'connections.mesh.pairing.disableHint'
                      : 'connections.mesh.pairing.startHint',
              )}
            </Alert>
          )}
          {busy && <LinearProgress />}
          {(stage === 'preparing' ||
            stage === 'applying' ||
            stage === 'connecting') &&
            status && <SetupProgress status={status} />}
          {stage === 'connecting' && (
            <Typography variant="body2" color="text.secondary">
              {t('connections.mesh.pairing.waitHint')}
            </Typography>
          )}
          {(stage === 'cancelling' ||
            stage === 'waiting' ||
            stage === 'confirming') && (
            <Typography variant="body2">
              {stage === 'cancelling' && connecting
                ? t('connections.mesh.pairing.cancellingLogin')
                : t(`connections.mesh.pairing.${stage}`)}
            </Typography>
          )}
          {(stage === 'verify' || stage === 'confirming') && status && (
            <>
              <Box
                sx={{
                  p: 1.5,
                  borderRadius: 2,
                  textAlign: 'center',
                  bgcolor: 'action.hover',
                }}
              >
                <Typography variant="body2" color="text.secondary">
                  {t('connections.mesh.pairing.verify')} · {status.remoteUser}
                </Typography>
                <Typography
                  variant="h4"
                  component="p"
                  sx={{
                    fontFamily: 'monospace',
                    letterSpacing: '0.12em',
                    fontWeight: 650,
                    color: 'text.primary',
                  }}
                >
                  {status.code}
                </Typography>
              </Box>
              {stage === 'verify' && (
                <Alert severity={canConfirm ? 'info' : 'warning'}>
                  {t(
                    canConfirm
                      ? 'connections.mesh.pairing.verifyHint'
                      : 'connections.mesh.pairing.unavailable',
                  )}
                </Alert>
              )}
            </>
          )}
          {stage === 'done' && (
            <Alert severity="success">
              {t(`connections.mesh.pairing.done.${label}`)}
            </Alert>
          )}
          {status?.warning && (
            <Alert severity="warning">{status.warning}</Alert>
          )}
          {stage === 'error' && (
            <Alert severity="error" sx={{ userSelect: 'text' }}>
              {sourceMissing && (
                <Typography variant="body2" sx={{ mb: 1 }}>
                  {t(
                    offerStandalone
                      ? 'connections.mesh.pairing.serverSourceMissing'
                      : 'connections.mesh.pairing.sourceMissing',
                  )}
                </Typography>
              )}
              <Typography variant={sourceMissing ? 'caption' : 'body2'}>
                {status?.error || t('connections.mesh.pairing.error')}
              </Typography>
            </Alert>
          )}
          {pollError && (
            <Alert severity="warning">
              {t('connections.mesh.pairing.pollError')}
            </Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap', gap: 0.5 }}>
        {inProgress && !busy && stage !== 'verify' && <TaskCenterButton />}
        {!inProgress && (
          <Button disabled={busy} onClick={close}>
            {t(status ? 'shared.actions.close' : 'shared.actions.cancel')}
          </Button>
        )}
        {offerStandalone && current && (
          <Button
            disabled={busy || !canPair}
            onClick={() => {
              close()
              setup.setRequest({ action: 'pair', peer: current })
            }}
          >
            {t('connections.mesh.pairing.reviewOptions')}
          </Button>
        )}
        {!status && request && (
          <Button
            variant="contained"
            color={request.action === 'undo' ? 'error' : 'primary'}
            disabled={
              busy ||
              (request.action === 'pair' &&
                (!canPair || !validUser || (standalone && !serverMissing))) ||
              (request.action === 'enableRecovery' &&
                (stale ||
                  request.identity !== snapshot.identity ||
                  request.peerId !== snapshot.peerId ||
                  !snapshot.pairedSsh)) ||
              (request.action === 'start' &&
                (stale || snapshot.state !== 'running'))
            }
            onClick={() =>
              request.action === 'pair'
                ? void run(
                    standalone ? 'pairStandalone' : 'pair',
                    request.peer.id,
                    user,
                    recover,
                  )
                : request.action === 'enableRecovery'
                  ? void run(
                      'enableRecovery',
                      request.peerId,
                      null,
                      null,
                      request.identity,
                    )
                  : void run(request.action)
            }
          >
            {t(
              request.action === 'pair'
                ? 'connections.mesh.pairing.begin'
                : `connections.mesh.pairing.${request.action}`,
            )}
          </Button>
        )}
        {canCancel && (
          <Button
            disabled={busy}
            color="error"
            onClick={() => void run('cancel')}
          >
            {t(
              connecting
                ? 'connections.mesh.pairing.cancelLogin'
                : 'connections.mesh.pairing.cancel',
            )}
          </Button>
        )}
        {stage === 'verify' && status && (
          <Button
            variant="contained"
            disabled={busy || !canConfirm}
            onClick={() => void run('confirm', status.peerId, status.code)}
          >
            {t('connections.mesh.pairing.confirm')}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}
