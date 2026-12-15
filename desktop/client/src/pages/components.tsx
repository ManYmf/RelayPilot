import {
  CodeRounded,
  DnsOutlined,
  ExtensionOutlined,
  HubOutlined,
  OpenInNewRounded,
  RefreshRounded,
  SchoolOutlined,
  SystemUpdateAltRounded,
  TerminalRounded,
} from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  Chip,
  Divider,
  LinearProgress,
  Paper,
  Stack,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { BasePage } from '@/components/base'
import { ContinueWorkspace } from '@/components/center/workspace-launch'
import { TailscaleInstallDialog } from '@/components/shared/tailscale-install-dialog'
import { useComponentManager } from '@/hooks/use-component-manager'
import type {
  ComponentUpdates,
  ExternalComponent,
  WindowsSshUpdates,
} from '@/services/bindings'
import { openNetworkSite } from '@/services/network-tools'
import {
  actionLabel,
  componentActions,
  type ComponentRequest,
  serverNeedsStop,
} from '@/utils/component-actions'
import { compareComponentVersion } from '@/utils/component-version'
import getSystem from '@/utils/get-system'

import { navigationItems } from './_navigation-meta'
import { ComponentActionDialog } from './component-action-dialog'

type ComponentId = ExternalComponent['id']

const groups = [
  { key: 'network', ids: ['tailscale', 'campus'] },
  { key: 'terminal', ids: ['sshClient', 'sshServer'] },
  { key: 'editor', ids: ['code', 'extension'] },
] as const

const icons = {
  tailscale: HubOutlined,
  campus: SchoolOutlined,
  sshClient: TerminalRounded,
  sshServer: DnsOutlined,
  code: CodeRounded,
  extension: ExtensionOutlined,
}

const products = {
  tailscale: 'Tailscale',
  campus: 'aTrust',
  code: 'VS Code',
  extension: 'Remote - SSH',
}

function ComponentRow({
  id,
  item,
  updates,
  sshUpdates,
  checking,
  request,
  editorInstalled,
  disabled,
  windows,
}: {
  id: ComponentId
  item?: ExternalComponent
  updates?: ComponentUpdates
  sshUpdates?: WindowsSshUpdates
  checking: boolean
  request: (request: ComponentRequest) => void
  editorInstalled: boolean
  disabled: boolean
  windows: boolean
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const Icon = icons[id]
  const site = id === 'sshClient' || id === 'sshServer' ? 'ssh' : id
  const name =
    id === 'sshClient' || id === 'sshServer'
      ? t(`connections.tools.name.${item?.standalone ? 'standalone' : id}`)
      : products[id]
  const state = item?.state ?? 'unknown'
  const actions = windows && item ? componentActions(item, editorInstalled) : []
  const stopFirst = item && serverNeedsStop(item)
  const systemSsh = id === 'sshClient' || id === 'sshServer'
  const sshStatus =
    systemSsh && state === 'installed' && !item?.standalone
      ? (sshUpdates?.[id] ?? (checking ? 'checking' : undefined))
      : undefined
  const latest =
    systemSsh || (id === 'extension' && !editorInstalled)
      ? undefined
      : updates?.[id]
  const comparison =
    latest === undefined
      ? null
      : compareComponentVersion(
          state === 'installed' ? (item?.version ?? null) : null,
          latest,
          id,
        )
  const versionKey =
    id === 'campus'
      ? 'campusUpdate'
      : id === 'extension'
        ? 'extensionUpdate'
        : 'update'
  const updateStatus = sshStatus ?? comparison
  const details = [
    item?.version ||
      (state === 'installed' && t('connections.tools.noVersion')),
    item?.running != null &&
      t(
        item.running
          ? 'connections.tools.running'
          : 'connections.tools.stopped',
      ),
  ].filter(Boolean)
  const destination =
    id === 'campus'
      ? navigationItems.campus
      : id === 'sshServer' || id === 'tailscale'
        ? navigationItems.mesh
        : null
  return (
    <Box
      sx={{
        display: 'grid',
        gridTemplateColumns: '32px minmax(0, 1fr)',
        alignItems: 'center',
        gap: '6px 12px',
        px: 1.75,
        py: 1.25,
        '@container (min-width: 530px)': {
          gridTemplateColumns: '32px minmax(0, 1fr) fit-content(54%)',
        },
      }}
    >
      <Box
        sx={{
          display: 'grid',
          placeItems: 'center',
          height: 32,
          borderRadius: 1.5,
          bgcolor: 'action.hover',
          color: 'primary.main',
        }}
      >
        <Icon fontSize="small" />
      </Box>
      <Box>
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 1,
          }}
        >
          <Typography
            component="h3"
            variant="subtitle2"
            sx={{ fontWeight: 650 }}
          >
            {name}
          </Typography>
          {windows && (
            <Chip
              size="small"
              variant="outlined"
              sx={{ height: 21, fontSize: 12 }}
              label={t(`connections.tools.state.${state}`)}
              color={
                state === 'installed'
                  ? 'success'
                  : state === 'partial'
                    ? 'warning'
                    : 'default'
              }
            />
          )}
        </Box>
        <Typography
          variant="body2"
          color="text.secondary"
          sx={{ mt: 0.25, fontVariantNumeric: 'tabular-nums' }}
        >
          {details.length
            ? details.join(' · ')
            : t(`connections.tools.description.${id}`)}
        </Typography>
        {updateStatus && (
          <Typography
            variant="body2"
            role="status"
            color={
              updateStatus === 'unavailable'
                ? 'warning.main'
                : updateStatus === 'available'
                  ? 'primary.main'
                  : 'text.secondary'
            }
          >
            {sshStatus
              ? t(`connections.tools.sshUpdate.${sshStatus}`)
              : comparison &&
                t(`connections.tools.${versionKey}.${comparison}`, {
                  version: latest,
                })}
          </Typography>
        )}
        {windows &&
          id === 'extension' &&
          !editorInstalled &&
          state !== 'unknown' && (
            <Typography variant="caption" color="text.secondary">
              {t('connections.tools.editorRequired')}
            </Typography>
          )}
        {item?.standalone && (
          <Typography variant="caption" color="text.secondary">
            {t('connections.tools.standalone')}
          </Typography>
        )}
        {stopFirst && (
          <Typography variant="caption" color="text.secondary">
            {t('connections.tools.stopFirst')}
          </Typography>
        )}
        {state === 'partial' &&
          !item?.standalone &&
          (id === 'code' || id === 'sshClient' || id === 'sshServer') && (
            <Typography variant="caption" color="text.secondary">
              {t('connections.tools.customInstall')}
            </Typography>
          )}
      </Box>
      <Box
        sx={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 0.5,
          gridColumn: '2',
          '@container (min-width: 530px)': {
            gridColumn: '3',
            justifyContent: 'flex-end',
          },
          '& button': { textTransform: 'none' },
        }}
      >
        {windows &&
          destination &&
          !(id === 'tailscale' && state === 'missing') && (
            <Button size="small" onClick={() => navigate(destination.path)}>
              {id === 'sshServer' && !item?.standalone
                ? t('connections.tools.action.pair')
                : t(destination.label)}
            </Button>
          )}
        {item &&
          actions.map((action) => (
            <Button
              key={action}
              size="small"
              disableElevation
              color={action === 'uninstall' ? 'error' : 'primary'}
              variant={
                action === 'install'
                  ? 'contained'
                  : action === 'update' && updateStatus === 'available'
                    ? 'outlined'
                    : 'text'
              }
              disabled={disabled || (action === 'uninstall' && stopFirst)}
              onClick={() => request({ item, action, name })}
            >
              {id === 'tailscale' && action === 'install'
                ? t('connections.mesh.action.install')
                : t(`connections.tools.action.${actionLabel(id, action)}`)}
            </Button>
          ))}
        {!windows && (
          <Button
            size="small"
            endIcon={<OpenInNewRounded />}
            onClick={() => openNetworkSite(site)}
          >
            {t(`connections.tools.action.${site}`)}
          </Button>
        )}
      </Box>
    </Box>
  )
}

export default function ComponentsPage() {
  const { t } = useTranslation()
  const windows = getSystem() === 'windows'
  const {
    inventory,
    refresh,
    updates,
    sshUpdates,
    checking,
    check,
    busy,
    managing,
    editorInstalled,
    report,
    manage,
    scanFailed,
  } = useComponentManager(windows)
  const [confirm, setConfirm] = useState<ComponentRequest | null>(null)
  const { data, error, isFetching } = inventory
  const count = data?.filter((item) => item.state === 'installed').length ?? 0
  const close = () => setConfirm(null)
  return (
    <BasePage
      title={t(navigationItems.components.label)}
      contentStyle={{
        padding: '6px 8px 12px',
        boxSizing: 'border-box',
        containerType: 'inline-size',
      }}
      header={
        windows && (
          <Stack direction="row" spacing={1}>
            <Button
              size="small"
              startIcon={<RefreshRounded />}
              disabled={busy}
              onClick={() => void refresh()}
            >
              {t('shared.actions.refresh')}
            </Button>
            <Button
              size="small"
              variant="outlined"
              sx={{ textTransform: 'none' }}
              startIcon={<SystemUpdateAltRounded />}
              disabled={busy}
              onClick={() => void check()}
            >
              {t(
                checking
                  ? 'connections.tools.checking'
                  : 'connections.tools.check',
              )}
            </Button>
          </Stack>
        )
      }
    >
      <Stack spacing={1.5} sx={{ overflowWrap: 'anywhere' }}>
        <ContinueWorkspace
          busy={busy || isFetching}
          inventory={error || scanFailed ? undefined : data}
        />
        {windows ? (
          <Box>
            {error || scanFailed || report?.stale ? (
              <Alert severity="warning">{t('connections.tools.failed')}</Alert>
            ) : (
              <Typography
                variant="subtitle1"
                role="status"
                sx={{ fontWeight: 650 }}
              >
                {isFetching
                  ? t('connections.tools.scanning')
                  : t('connections.tools.summary', { count })}
              </Typography>
            )}
            <Typography variant="body2" color="text.secondary">
              {t('connections.tools.hint')}
            </Typography>
            {busy && <LinearProgress sx={{ mt: 1 }} />}
          </Box>
        ) : (
          <Alert severity="info">{t('connections.tools.windowsOnly')}</Alert>
        )}
        {report && (
          <Alert
            severity={
              report.result === 'completed'
                ? 'success'
                : report.stale ||
                    report.result === 'unverified' ||
                    report.result === 'restartRequired'
                  ? 'warning'
                  : 'info'
            }
          >
            <strong>{report.name}</strong> ·{' '}
            {t(`connections.tools.outcome.${report.result}`)}
          </Alert>
        )}
        {groups.map(({ key, ids }) => (
          <section key={key}>
            <Typography
              component="h2"
              variant="subtitle2"
              sx={{ color: 'text.secondary', mb: 0.75 }}
            >
              {t(`connections.tools.groups.${key}`)}
            </Typography>
            <Stack
              component={Paper}
              variant="outlined"
              divider={<Divider />}
              sx={{ borderRadius: 2 }}
            >
              {ids.map((id) => (
                <ComponentRow
                  key={id}
                  id={id}
                  item={
                    error || scanFailed || report?.stale
                      ? undefined
                      : data?.find((item) => item.id === id)
                  }
                  updates={updates}
                  sshUpdates={sshUpdates}
                  checking={checking}
                  request={setConfirm}
                  editorInstalled={editorInstalled}
                  disabled={busy}
                  windows={windows}
                />
              ))}
            </Stack>
          </section>
        ))}
        {windows && (
          <Typography variant="caption" color="text.secondary">
            {t('connections.tools.sources')}
          </Typography>
        )}
      </Stack>
      {confirm &&
        (confirm.item.id === 'tailscale' && confirm.action === 'install' ? (
          <TailscaleInstallDialog
            disabled={busy || !!error || scanFailed}
            onClose={close}
          />
        ) : (
          <ComponentActionDialog
            request={confirm}
            busy={managing}
            onClose={close}
            onConfirm={(localPackage) =>
              void manage(confirm, localPackage).finally(close)
            }
          />
        ))}
    </BasePage>
  )
}
