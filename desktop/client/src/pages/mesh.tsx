import {
  CodeRounded,
  ComputerRounded,
  ContentCopyRounded,
  FolderOpenRounded,
  NetworkPingRounded,
  RefreshRounded,
  SettingsOutlined,
  TerminalRounded,
} from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControlLabel,
  IconButton,
  LinearProgress,
  Paper,
  Skeleton,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'

import { BasePage, Switch } from '@/components/base'
import { ComponentManagerLink } from '@/components/shared/component-manager-link'
import { TailscaleInstallDialog } from '@/components/shared/tailscale-install-dialog'
import { useNetworkObservation } from '@/hooks/use-network'
import { useTunStatus } from '@/hooks/use-system-state'
import type { MeshDevice, MeshSnapshot } from '@/services/bindings'
import {
  type MeshAction,
  type RemoteTool,
  configureMesh,
  controlMesh,
  copyMeshIp,
  getMeshSnapshot,
  launchRemote,
  meshStatusKey,
  pingRemote,
} from '@/services/mesh'
import { meshState } from '@/utils/network-status'

import { ManagedSsh, MeshSetupDialog } from './mesh-setup'
import { useMeshSetup } from './use-mesh-setup'

const row = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }
const fill = { flex: '1 1 190px', minWidth: 0, overflowWrap: 'anywhere' }
const panel = { p: 2, borderRadius: 2 }

function Addresses({ device }: { device: MeshDevice }) {
  const { t } = useTranslation()
  return (
    <Box sx={{ ...row, gap: 0.25, color: 'text.secondary' }}>
      {device.ips.map((ip) => (
        <Box
          key={ip}
          sx={{ display: 'flex', alignItems: 'center', minWidth: 0 }}
        >
          <Typography
            variant="body2"
            sx={{ fontVariantNumeric: 'tabular-nums', userSelect: 'text' }}
          >
            {ip}
          </Typography>
          <Tooltip title={t('connections.mesh.copy')}>
            <IconButton
              size="small"
              color="inherit"
              aria-label={`${t('connections.mesh.copy')} ${ip}`}
              onClick={() => void copyMeshIp(ip).catch(() => {})}
            >
              <ContentCopyRounded sx={{ fontSize: 15 }} />
            </IconButton>
          </Tooltip>
        </Box>
      ))}
    </Box>
  )
}

function PeerSettings({
  peer,
  snapshot,
  stale,
  close,
}: {
  peer: MeshDevice
  snapshot: MeshSnapshot
  stale: boolean
  close: () => void
}) {
  const { t } = useTranslation()
  const trusted = snapshot.peerId === peer.id
  const [username, setUsername] = useState(trusted ? snapshot.username : '')
  const [enabled, setEnabled] = useState(trusted ? snapshot.enabled : true)
  const [saving, setSaving] = useState(false)
  const current = snapshot.peers.find((device) => device.id === peer.id)
  const save = async (remove: boolean) => {
    setSaving(true)
    try {
      const { ok } = remove
        ? await configureMesh(false, null, '')
        : await configureMesh(enabled, peer.id, username.trim())
      if (ok) close()
    } catch {
      // The mutation service displays the backend failure.
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog open maxWidth="xs" fullWidth onClose={saving ? undefined : close}>
      <DialogTitle>{t('connections.mesh.remote')}</DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 0.5, overflowWrap: 'anywhere' }}>
          <Box>
            <Typography variant="subtitle2">
              {(current ?? peer).name}
            </Typography>
            <Addresses device={current ?? peer} />
          </Box>
          <TextField
            label={t('connections.mesh.username')}
            helperText={t('connections.mesh.usernameHint')}
            value={username}
            autoComplete="off"
            disabled={saving}
            onChange={(event) => setUsername(event.target.value)}
            size="small"
          />
          <Box>
            <FormControlLabel
              sx={{ ml: 0, gap: 1 }}
              label={t('connections.mesh.automatic')}
              control={
                <Switch
                  checked={enabled}
                  disabled={saving}
                  onChange={(_, checked) => setEnabled(checked)}
                />
              }
            />
            <Typography variant="body2" color="text.secondary">
              {t('connections.mesh.automaticHint')}
            </Typography>
          </Box>
          <Alert severity="info">{t('connections.mesh.trustHelp')}</Alert>
          {(!current || stale) && (
            <Alert severity="warning">{t('connections.mesh.missing')}</Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap' }}>
        {trusted && (
          <Button
            color="error"
            disabled={saving || stale}
            onClick={() => void save(true)}
          >
            {t('connections.mesh.remove')}
          </Button>
        )}
        <Button disabled={saving} onClick={close}>
          {t('shared.actions.cancel')}
        </Button>
        <Button
          variant="contained"
          disabled={saving || stale || !current || !username.trim()}
          onClick={() => void save(false)}
        >
          {trusted ? t('shared.actions.save') : t('connections.mesh.pick')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

function RemoteActions({
  peer,
  snapshot,
  disabled,
}: {
  peer: MeshDevice
  snapshot: MeshSnapshot
  disabled: boolean
}) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [ping, setPing] = useState('')
  const available =
    !disabled &&
    peer.online &&
    snapshot.route === 'ok' &&
    snapshot.state === 'running'
  const run = async (kind: RemoteTool | 'ping') => {
    setBusy(true)
    try {
      if (kind === 'ping') {
        setPing('')
        const result = await pingRemote(peer.id)
        if (result.ok) {
          const [path, latency] = result.value.split(' · ')
          setPing(
            (path === 'direct' || path === 'relay') && latency
              ? `${t(`connections.mesh.${path}`)} · ${latency}`
              : result.value,
          )
        }
      } else {
        await launchRemote(kind, peer.id)
      }
    } catch {
      // The mutation service displays the backend failure.
    } finally {
      setBusy(false)
    }
  }
  const tools = [
    ['ssh', TerminalRounded],
    ['code', CodeRounded],
    ['sftp', FolderOpenRounded],
    ['ping', NetworkPingRounded],
  ] as const
  return (
    <Stack spacing={1} sx={{ mt: 1.5 }}>
      <Box sx={row}>
        {tools
          .filter(([kind]) => kind !== 'ssh' || !snapshot.pairedSsh)
          .map(([kind, Icon]) => (
            <Button
              key={kind}
              size="small"
              startIcon={<Icon />}
              variant={kind === 'ssh' ? 'contained' : 'outlined'}
              disabled={
                !available || busy || (kind !== 'ping' && !snapshot.username)
              }
              onClick={() => void run(kind)}
            >
              {t(`connections.mesh.${kind}`)}
            </Button>
          ))}
      </Box>
      {ping && available && (
        <Typography variant="body2" role="status">
          {ping}
        </Typography>
      )}
      <Typography variant="caption" color="text.secondary">
        {t(
          !available
            ? 'connections.mesh.verify'
            : snapshot.managed
              ? 'connections.mesh.pairing.remoteHint'
              : 'connections.mesh.prerequisite',
        )}
      </Typography>
    </Stack>
  )
}

function Peers({
  snapshot,
  stale,
  pair,
}: {
  snapshot: MeshSnapshot
  stale: boolean
  pair: (peer: MeshDevice) => void
}) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState<MeshDevice | null>(null)
  const { peers, peerId } = snapshot
  const trusted =
    snapshot.pairedSsh && (stale || snapshot.route !== 'ok')
      ? undefined
      : peers.find((device) => device.id === peerId)
  const devices = trusted
    ? [trusted, ...peers.filter((device) => device.id !== peerId)]
    : peers
  return (
    <Paper variant="outlined" sx={panel}>
      <Box sx={row}>
        <Typography variant="subtitle1" sx={{ ...fill, fontWeight: 650 }}>
          {t('connections.mesh.peers')}
        </Typography>
        <Typography variant="body2" color="text.secondary">
          {peers.filter((device) => device.online).length} / {peers.length}{' '}
          {t('connections.mesh.online')}
        </Typography>
      </Box>
      {!snapshot.managed && !!devices.length && (
        <Typography variant="body2" sx={{ mt: 0.5 }} color="text.secondary">
          {t('connections.mesh.pairing.guide')}
        </Typography>
      )}
      {peerId && !peers.some((peer) => peer.id === peerId) && (
        <Alert
          sx={{ mt: 1 }}
          severity="warning"
          action={
            !snapshot.managed && (
              <Button
                disabled={stale}
                size="small"
                onClick={() =>
                  void configureMesh(false, null, '').catch(() => {})
                }
              >
                {t('connections.mesh.remove')}
              </Button>
            )
          }
        >
          {t('connections.mesh.missing')}
        </Alert>
      )}
      {!peerId && !devices.length && (
        <Typography variant="body2" sx={{ mt: 1 }} color="text.secondary">
          {t('connections.mesh.empty')}
        </Typography>
      )}
      {devices.map((peer) => (
        <Box key={peer.id} sx={{ mt: 1.5, overflowWrap: 'anywhere' }}>
          <Divider sx={{ mb: 1.5 }} />
          <Box sx={row}>
            <ComputerRounded color={peer.online ? 'primary' : 'disabled'} />
            <Box sx={fill}>
              <Box sx={row}>
                <Typography variant="subtitle2" sx={{ fontWeight: 650 }}>
                  {peer.name}
                </Typography>
                {peer === trusted && (
                  <Chip
                    size="small"
                    label={t('connections.mesh.trusted')}
                    color="primary"
                    variant="outlined"
                  />
                )}
                <Typography variant="caption" color="text.secondary">
                  {[
                    peer.os,
                    t(
                      peer.online
                        ? 'connections.mesh.online'
                        : 'connections.mesh.disconnected',
                    ),
                    peer.online &&
                      (peer.path === 'relay' || peer.path === 'direct') &&
                      t(`connections.mesh.${peer.path}`),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Typography>
              </Box>
              <Addresses device={peer} />
            </Box>
            {!snapshot.managed && (
              <Box sx={row}>
                <Button
                  size="small"
                  disabled={stale}
                  onClick={() => setEditing(peer)}
                >
                  {t(
                    peer.id === peerId
                      ? 'connections.mesh.remote'
                      : 'connections.mesh.pairing.manual',
                  )}
                </Button>
                {peer.os.toLowerCase() === 'windows' && (
                  <Button
                    size="small"
                    variant="contained"
                    disabled={
                      stale ||
                      !peer.online ||
                      snapshot.exitNode ||
                      snapshot.needsIsolation
                    }
                    onClick={() => pair(peer)}
                  >
                    {t('connections.mesh.pairing.pair')}
                  </Button>
                )}
              </Box>
            )}
          </Box>
          {peer === trusted && (
            <RemoteActions
              key={`${peer.id}/${snapshot.ip}/${peer.online}/${snapshot.route}`}
              peer={peer}
              snapshot={snapshot}
              disabled={stale}
            />
          )}
        </Box>
      ))}
      {editing && !snapshot.managed && (
        <PeerSettings
          peer={editing}
          snapshot={snapshot}
          stale={stale}
          close={() => setEditing(null)}
        />
      )}
    </Paper>
  )
}

function Diagnostics({ snapshot }: { snapshot: MeshSnapshot }) {
  const { t, i18n } = useTranslation()
  const tun = useTunStatus()
  const { campus, route, sshServer, updatedAt, exclusions, diagnostics } =
    snapshot
  const unknown = t('connections.mesh.unknown')
  const checks = [
    [
      t('connections.mesh.routes'),
      route === 'ok' || route === 'conflict' || route === 'unpaired'
        ? t(`connections.mesh.route.${route}`)
        : unknown,
      route === 'conflict',
    ],
    [
      t('connections.mesh.tun'),
      t(`home.relay.tun.${tun}`),
      tun === 'unavailable' || tun === 'offline',
    ],
    [
      t('connections.mesh.campus'),
      campus === 'connected' || campus === 'inactive' || campus === 'conflict'
        ? t(`connections.mesh.vpn.${campus}`)
        : unknown,
      campus === 'conflict',
    ],
    [
      t('connections.mesh.sshServer'),
      sshServer === 'running' ||
      sshServer === 'stopped' ||
      sshServer === 'missing'
        ? t(`connections.mesh.serverState.${sshServer}`)
        : unknown,
      false,
    ],
  ] as const
  return (
    <Paper variant="outlined" sx={panel}>
      <Stack spacing={1.5} sx={{ containerType: 'inline-size' }}>
        <Box sx={row}>
          <Typography variant="subtitle1" sx={{ ...fill, fontWeight: 650 }}>
            {t('connections.mesh.checks')}
          </Typography>
          {updatedAt !== null && updatedAt > 0 && (
            <Typography variant="caption" color="text.secondary">
              {t('shared.labels.updateAt')}{' '}
              {new Date(updatedAt * 1000).toLocaleTimeString(i18n.language)}
            </Typography>
          )}
        </Box>
        <Box
          sx={{
            display: 'grid',
            gap: 1.5,
            gridTemplateColumns: 'repeat(2,minmax(0,1fr))',
            '@container (min-width: 440px)': {
              gridTemplateColumns: 'repeat(4,minmax(0,1fr))',
            },
          }}
        >
          {checks.map(([name, status, warning]) => (
            <Box key={name}>
              <Typography variant="caption" color="text.secondary">
                {name}
              </Typography>
              <Typography
                variant="body2"
                color={warning ? 'warning.main' : 'text.primary'}
                sx={{ fontWeight: 600 }}
              >
                {status}
              </Typography>
            </Box>
          ))}
        </Box>
        {exclusions.length > 0 && (
          <Typography
            variant="body2"
            color="text.secondary"
            sx={{ overflowWrap: 'anywhere', userSelect: 'text' }}
          >
            {t('connections.mesh.exclusions')} · {exclusions.join(' · ')}
          </Typography>
        )}
        {snapshot.exitNode && !diagnostics.length && (
          <Alert severity="warning">{t('connections.mesh.exitNode')}</Alert>
        )}
        {diagnostics.length > 0 && (
          <Alert
            severity="warning"
            sx={{ overflowWrap: 'anywhere', userSelect: 'text' }}
          >
            {diagnostics.map((line) => (
              <div key={line}>{line}</div>
            ))}
          </Alert>
        )}
      </Stack>
    </Paper>
  )
}

type ControlDialog =
  | 'install'
  | 'isolate'
  | 'login'
  | 'disconnect'
  | 'autostart'
  | 'manual'
  | 'advanced'

function ControlPanel({
  snapshot,
  stale,
}: {
  snapshot: MeshSnapshot
  stale: boolean
}) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [dialog, setDialog] = useState<ControlDialog | null>(null)
  const [server, setServer] = useState('')
  const { local } = snapshot
  const state = meshState(snapshot.state)
  const run = async (action: MeshAction) => {
    setBusy(true)
    try {
      const { ok } = await controlMesh(
        action,
        action === 'login' ? server.trim() || null : null,
      )
      if (ok) {
        setDialog(null)
        setServer('')
      }
    } catch {
      // The mutation service displays the backend failure.
    } finally {
      setBusy(false)
    }
  }
  const primary =
    state === 'missing'
      ? 'install'
      : state === 'login'
        ? 'login'
        : snapshot.needsIsolation && state === 'stopped'
          ? 'isolate'
          : state === 'stopped'
            ? 'connect'
            : state === 'running'
              ? 'disconnect'
              : null
  const message =
    state === 'unknown'
      ? t('connections.mesh.unknown')
      : t(`connections.mesh.state.${state}`)
  const close = () => {
    setDialog(null)
    setServer('')
  }
  return (
    <Box
      component="section"
      className="relay-overview"
      sx={{ '&.relay-overview': { mb: 0 } }}
    >
      <Box className="relay-overview__main">
        <Box className="relay-overview__copy">
          <Typography component="div" className="relay-overview__label">
            <span
              className={
                state === 'running' && !stale
                  ? 'relay-dot relay-dot--live'
                  : 'relay-dot'
              }
            />
            Tailscale
            {local && ` · ${t('connections.mesh.local')} · ${local.name}`}
          </Typography>
          <Typography
            component="h2"
            className="relay-overview__title"
            aria-live="polite"
          >
            {stale ? t('connections.mesh.unknown') : message}
          </Typography>
          {local && (
            <Box sx={{ '& > div': { color: '#c5dbd3' } }}>
              <Addresses device={local} />
            </Box>
          )}
          {(state === 'missing' ||
            state === 'login' ||
            state === 'starting' ||
            state === 'offline') && (
            <Typography className="relay-overview__profile">
              {t(
                state === 'offline'
                  ? 'connections.mesh.offline'
                  : state === 'starting'
                    ? 'connections.mesh.startingHint'
                    : 'connections.mesh.setup',
              )}
            </Typography>
          )}
        </Box>
        <Box sx={row}>
          {state === 'running' && snapshot.needsIsolation && (
            <Button
              variant="outlined"
              color="inherit"
              disabled={busy || stale}
              onClick={() => setDialog('isolate')}
            >
              {t('connections.mesh.action.isolate')}
            </Button>
          )}
          {primary && (
            <Button
              className="relay-overview__connect"
              disabled={busy || stale}
              variant="contained"
              onClick={() => {
                if (primary === 'connect') void run(primary)
                else setDialog(primary)
              }}
            >
              {t(`connections.mesh.action.${primary}`)}
            </Button>
          )}
          {(state === 'running' || state === 'stopped') && (
            <Tooltip title={t('connections.mesh.advanced')}>
              <IconButton
                color="inherit"
                aria-label={t('connections.mesh.advanced')}
                disabled={busy || stale}
                onClick={() => setDialog('advanced')}
              >
                <SettingsOutlined />
              </IconButton>
            </Tooltip>
          )}
        </Box>
      </Box>
      {dialog === 'install' ? (
        <TailscaleInstallDialog disabled={stale} onClose={close} />
      ) : (
        dialog && (
          <Dialog
            maxWidth="xs"
            fullWidth
            open
            onClose={busy ? undefined : close}
          >
            <DialogTitle>
              {dialog === 'advanced'
                ? t('connections.mesh.advanced')
                : t(`connections.mesh.action.${dialog}`)}
            </DialogTitle>
            <DialogContent>
              {dialog === 'advanced' ? (
                <Stack spacing={1}>
                  {(['isolate', 'autostart', 'manual'] as const).map(
                    (action) => (
                      <Button
                        key={action}
                        variant="outlined"
                        disabled={stale}
                        onClick={() => setDialog(action)}
                      >
                        {t(`connections.mesh.action.${action}`)}
                      </Button>
                    ),
                  )}
                </Stack>
              ) : dialog === 'login' ? (
                <Stack spacing={2.5}>
                  <Typography variant="body2">
                    {t('connections.mesh.loginHelp')}
                  </Typography>
                  <TextField
                    label={t('connections.mesh.server')}
                    value={server}
                    disabled={busy}
                    onChange={(event) => setServer(event.target.value)}
                    size="small"
                    type="url"
                    autoComplete="off"
                    placeholder="https://…"
                  />
                </Stack>
              ) : (
                <Typography variant="body2">
                  {t(
                    dialog === 'isolate'
                      ? 'connections.mesh.confirmIsolate'
                      : dialog === 'disconnect'
                        ? 'connections.mesh.confirmDisconnect'
                        : dialog === 'manual'
                          ? 'connections.mesh.confirmManual'
                          : 'connections.mesh.confirmAutostart',
                  )}
                </Typography>
              )}
              {busy && <LinearProgress sx={{ mt: 2 }} />}
            </DialogContent>
            <DialogActions>
              <Button onClick={close} disabled={busy}>
                {t('shared.actions.cancel')}
              </Button>
              {dialog !== 'advanced' && (
                <Button
                  disabled={busy || stale}
                  variant="contained"
                  onClick={() => void run(dialog)}
                >
                  {t(`connections.mesh.action.${dialog}`)}
                </Button>
              )}
            </DialogActions>
          </Dialog>
        )
      )}
    </Box>
  )
}

export default function MeshPage() {
  const { t } = useTranslation()
  const setup = useMeshSetup()
  const { data, error, refetch, isFetching } = useNetworkObservation(
    meshStatusKey,
    getMeshSnapshot,
  )
  return (
    <BasePage
      title={t('layout.components.navigation.tabs.mesh')}
      contentStyle={{ padding: 16 }}
      header={
        <Box sx={row}>
          <Button size="small" component={Link} to="/workspace">
            {t('layout.components.navigation.tabs.workspace')}
          </Button>
          <ComponentManagerLink
            disabled={setup.inProgress || setup.busy || !!setup.request}
          />
          <Button
            size="small"
            startIcon={<RefreshRounded />}
            disabled={isFetching}
            onClick={() => void refetch()}
          >
            {t('shared.actions.refresh')}
          </Button>
        </Box>
      }
    >
      <Stack spacing={1.75} sx={{ overflowWrap: 'anywhere' }}>
        {error && (
          <Alert severity="error">{t('connections.mesh.unavailable')}</Alert>
        )}
        {!data && !error && <Skeleton variant="rounded" height={160} />}
        {data && (
          <>
            <ControlPanel snapshot={data} stale={!!error} />
            {setup.pollError && !setup.status && (
              <Alert severity="warning">
                {t('connections.mesh.pairing.pollError')}
              </Alert>
            )}
            <ManagedSsh snapshot={data} stale={!!error} setup={setup} />
            {(setup.request || setup.status) && (
              <MeshSetupDialog snapshot={data} stale={!!error} setup={setup} />
            )}
            <Box hidden={data.state !== 'running'}>
              <Peers
                snapshot={data}
                stale={
                  !!error || data.state !== 'running' || !setup.initialized
                }
                pair={(peer) => setup.setRequest({ action: 'pair', peer })}
              />
            </Box>
            <Diagnostics snapshot={data} />
          </>
        )}
      </Stack>
    </BasePage>
  )
}
