import {
  CodeRounded,
  ComputerOutlined,
  FolderOpenOutlined,
  LanguageRounded,
  TerminalRounded,
} from '@mui/icons-material'
import { Alert, Button, Snackbar } from '@mui/material'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { navigationItems } from '@/pages/_navigation-meta'
import type { ExternalComponent } from '@/services/bindings'
import { openWorkspace, missingComponents } from '@/services/workspaces'
import { setLaunch, type Tool, useLaunch, workspaces } from '@/store/workspaces'

export function WorkspaceSymbol({ tool }: { tool: Tool }) {
  const Icon = {
    code: CodeRounded,
    rdp: ComputerOutlined,
    web: LanguageRounded,
    sftp: FolderOpenOutlined,
    ssh: TerminalRounded,
  }[tool]
  return <Icon fontSize="small" />
}

function useMissingLabel() {
  const { t } = useTranslation()
  return (missing: ExternalComponent['id'][]) =>
    missing
      .map((id) =>
        id === 'sshClient' || id === 'sshServer'
          ? t(`connections.tools.name.${id}`)
          : {
              tailscale: 'Tailscale',
              code: 'VS Code',
              extension: 'Remote - SSH',
              campus: 'aTrust',
            }[id],
      )
      .join(' · ')
}

// The request only lives in this WebView and only for this exact saved entry.
// Installing components alone must never launch a remote connection.
export function ContinueWorkspace({
  busy,
  inventory,
}: {
  busy: boolean
  inventory?: ExternalComponent[]
}) {
  const { t } = useTranslation()
  const state = useLaunch()
  const rows = workspaces.useValue()
  const formatMissing = useMissingLabel()
  if (state?.status !== 'waiting' || !rows.includes(state.workspace))
    return null
  const item = state.workspace
  const missing = inventory
    ? missingComponents(item.tool, inventory)
    : state.missing
  return (
    <Alert
      severity="info"
      onClose={() => setLaunch(null)}
      sx={{
        '& .MuiAlert-message': {
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 1,
        },
      }}
    >
      <span>
        {t('center.workspace.continue', { name: item.title })}
        {missing?.length ? ' · ' + formatMissing(missing) : null}
      </span>
      <Button
        size="small"
        color="inherit"
        disabled={busy}
        sx={{ ml: 'auto' }}
        onClick={() => openWorkspace(item)}
      >
        {t('center.workspace.again')}
      </Button>
    </Alert>
  )
}

export function LaunchFeedback() {
  const formatMissing = useMissingLabel()
  const state = useLaunch()
  const { t } = useTranslation()
  const navigate = useNavigate()
  if (!state || state.status === 'waiting') return null
  const { status, missing } = state
  const page =
    status === 'component' || status === 'inventory'
      ? navigationItems.components
      : ['offline', 'device', 'route', 'unavailable'].includes(status)
        ? navigationItems.mesh
        : status === 'account'
          ? navigationItems.workspace
          : null
  const clear = () => {
    if (status !== 'opening') setLaunch(null)
  }
  return (
    <Snackbar
      open
      key={status}
      autoHideDuration={page ? null : 4800}
      onClose={clear}
    >
      <Alert
        severity={
          status === 'started'
            ? 'success'
            : status === 'opening'
              ? 'info'
              : 'warning'
        }
        onClose={status === 'opening' ? undefined : clear}
      >
        {t(`center.workspace.${status}`)}
        {missing?.length ? ' ' + formatMissing(missing) : null}
        {page && (
          <Button
            size="small"
            color="inherit"
            onClick={() => {
              const item = workspaces
                .get()
                .find((entry) => entry.id === state.id)
              if (page === navigationItems.components && item) {
                setLaunch({
                  id: state.id,
                  status: 'waiting',
                  workspace: item,
                  missing,
                })
              } else clear()
              void navigate(page.path)
            }}
          >
            {t(page.label)}
          </Button>
        )}
      </Alert>
    </Snackbar>
  )
}
