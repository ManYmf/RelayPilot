import {
  AddRounded,
  ArrowOutwardRounded,
  DeleteOutlineRounded,
  EditOutlined,
  StarOutlineRounded,
  StarRounded,
} from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  IconButton,
  LinearProgress,
  MenuItem,
  Stack,
  Tab,
  Tabs,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useSearchParams } from 'react-router'

import { BasePage } from '@/components/base'
import { CardGrid, Panel, SymbolBox } from '@/components/center/panel'
import { WorkspaceSymbol } from '@/components/center/workspace-launch'
import { getMeshSnapshot, meshStatusKey } from '@/services/mesh'
import { showNotice } from '@/services/notice-service'
import { useQuery } from '@/services/query-client'
import { openWorkspace } from '@/services/workspaces'
import {
  byRecent,
  type Tool,
  tools,
  useLaunch,
  validWorkspace,
  type Workspace,
  workspaces,
} from '@/store/workspaces'

import { navigationItems } from './_navigation-meta'

function update(edit: (items: Workspace[]) => Workspace[]) {
  const ok = workspaces.update(edit)
  if (!ok) showNotice.error('center.noStorage')
  return ok
}

function Editor({
  item,
  close,
}: {
  item: Workspace | null
  close: () => void
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const rows = workspaces.useValue()
  const [title, setTitle] = useState(item?.title ?? '')
  const [tool, setTool] = useState<Tool>(item?.tool ?? 'code')
  const [location, setLocation] = useState(item?.location ?? '')
  const [favorite, setFavorite] = useState(item?.favorite ?? true)
  const [confirmed, setConfirmed] = useState('')
  const remote = tool !== 'web'
  const { data, error, isFetching, refetch } = useQuery({
    queryKey: meshStatusKey,
    queryFn: () => getMeshSnapshot(true),
    enabled: remote,
    staleTime: 0,
    revalidateOnMount: true,
    retry: false,
    refetchOnWindowFocus: true,
  })
  const mesh = !isFetching && !error && remote ? data : undefined
  const peer = mesh?.peers.find((p) => p.id === mesh.peerId)
  const identity = peer && mesh ? mesh.identity : ''
  const rebind =
    remote && !!item?.identity && !!identity && item.identity !== identity
  const needsUser = remote && tool !== 'rdp' && mesh && !mesh.username
  const record: Workspace = {
    id: item?.id ?? 'new',
    title: title.trim(),
    tool,
    favorite,
    identity,
    location: tool === 'code' || tool === 'web' ? location.trim() : '',
    opened: item?.opened ?? null,
  }
  const duplicate = rows.some(
    (row) =>
      row !== item && row.title.toLowerCase() === record.title.toLowerCase(),
  )
  const save = () => {
    const changed =
      item &&
      (item.tool !== tool ||
        item.identity !== identity ||
        item.location !== record.location)
    const next = {
      ...record,
      id: item?.id ?? crypto.randomUUID(),
      opened: changed ? null : record.opened,
    }
    if (
      update((current) =>
        item
          ? current.map((row) => (row === item ? next : row))
          : [next, ...current],
      )
    )
      close()
  }
  return (
    <Dialog open fullWidth maxWidth="xs" onClose={close}>
      <DialogTitle>
        {item ? t('center.edit') : t('center.workspace.new')}
      </DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 2, pt: 1 }}>
          <TextField
            size="small"
            label={t('center.name')}
            value={title}
            slotProps={{ htmlInput: { maxLength: 48 } }}
            onChange={(e) => setTitle(e.target.value)}
            error={duplicate}
            helperText={t('center.workspace.nameHint')}
          />
          <TextField
            select
            size="small"
            label={t('center.workspace.tool')}
            value={tool}
            onChange={(e) => {
              setTool(e.target.value as Tool)
              setLocation(e.target.value === item?.tool ? item.location : '')
              setConfirmed('')
            }}
          >
            {tools.map((id) => (
              <MenuItem key={id} value={id}>
                {t(`center.workspace.${id}`)}
              </MenuItem>
            ))}
          </TextField>
          {remote &&
            (isFetching ? (
              <LinearProgress />
            ) : !identity || needsUser ? (
              <Alert severity="warning">
                {t(
                  needsUser
                    ? 'center.workspace.account'
                    : 'center.workspace.device',
                )}
                <Stack direction="row">
                  <Button
                    size="small"
                    color="inherit"
                    onClick={() => void refetch()}
                  >
                    {t('center.refresh')}
                  </Button>
                  <Button
                    size="small"
                    color="inherit"
                    onClick={() => navigate('/mesh')}
                  >
                    {t(navigationItems.mesh.label)}
                  </Button>
                </Stack>
              </Alert>
            ) : (
              <Box
                sx={{
                  p: 1.5,
                  borderRadius: 2,
                  bgcolor: 'action.hover',
                  overflowWrap: 'anywhere',
                }}
              >
                <Typography variant="caption" color="text.secondary">
                  {t('center.workspace.deviceLabel')}
                </Typography>
                <Typography sx={{ fontWeight: 700 }}>
                  {peer?.name} {tool !== 'rdp' && ' · ' + mesh?.username}
                </Typography>
                {rebind && (
                  <FormControlLabel
                    control={
                      <Checkbox
                        checked={confirmed === identity}
                        onChange={(_, checked) =>
                          setConfirmed(checked ? identity : '')
                        }
                      />
                    }
                    label={t('center.workspace.rebind')}
                  />
                )}
              </Box>
            ))}
          {(tool === 'code' || !remote) && (
            <TextField
              size="small"
              label={t(
                remote ? 'center.workspace.folder' : 'center.workspace.url',
              )}
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              placeholder={remote ? '/srv/project' : 'https://example.org/'}
              slotProps={{ htmlInput: { maxLength: remote ? 512 : 1024 } }}
              error={
                !!location &&
                !!title &&
                (!remote || !!identity) &&
                !validWorkspace(record)
              }
              helperText={
                remote
                  ? 'C:\\Projects\\demo  ·  /srv/project'
                  : t('center.workspace.urlHint')
              }
            />
          )}
          {remote && (
            <Typography variant="body2" color="text.secondary">
              {t(
                tool === 'rdp'
                  ? 'center.workspace.rdpHint'
                  : 'center.workspace.credentials',
              )}
            </Typography>
          )}
          <FormControlLabel
            control={
              <Checkbox
                checked={favorite}
                onChange={(_, value) => setFavorite(value)}
              />
            }
            label={t('center.workspace.fav')}
          />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close}>{t('center.cancel')}</Button>
        <Button
          variant="contained"
          disabled={
            !validWorkspace(record) ||
            !!needsUser ||
            duplicate ||
            (rebind && confirmed !== identity)
          }
          onClick={save}
        >
          {t('center.save')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

export default function WorkspacePage() {
  const { t, i18n } = useTranslation()
  const rows = workspaces.useValue()
  const [params, setParams] = useSearchParams()
  const [editing, setEditing] = useState<Workspace | null>(() => null)
  const [removing, setRemoving] = useState<Workspace>()
  const [recent, setRecent] = useState(false)
  const busy = useLaunch()?.status === 'opening'
  const visible = recent
    ? byRecent(rows.filter((item) => item.opened))
    : [...rows].sort((a, b) => Number(b.favorite) - Number(a.favorite))
  return (
    <BasePage
      title={t(navigationItems.workspace.label)}
      contentStyle={{ padding: '2px 8px 18px', boxSizing: 'border-box' }}
      header={
        <Button
          size="small"
          variant="contained"
          startIcon={<AddRounded />}
          disabled={rows.length >= 48 || busy || !workspaces.readable}
          onClick={() => setParams({ new: '1' })}
        >
          {t('center.workspace.new')}
        </Button>
      }
    >
      <Stack sx={{ gap: 1.5 }}>
        <Typography variant="body2" color="text.secondary">
          {t('center.workspace.intro')}
        </Typography>
        {!workspaces.readable && (
          <Alert severity="warning">{t('center.storageRead')}</Alert>
        )}
        <Tabs
          value={recent ? 1 : 0}
          onChange={(_, value) => setRecent(value === 1)}
        >
          <Tab label={t('center.workspace.all')} />
          <Tab label={t('center.workspace.recent')} />
        </Tabs>
        {!visible.length && (
          <Alert severity="info">
            {t(recent ? 'center.workspace.noRecent' : 'center.workspace.empty')}
          </Alert>
        )}
        <CardGrid>
          {visible.map((item) => {
            const pin = t(
              item.favorite ? 'center.workspace.unpin' : 'center.workspace.pin',
            )
            return (
              <Panel key={item.id}>
                <Stack sx={{ gap: 1.25 }}>
                  <Stack
                    direction="row"
                    sx={{ alignItems: 'center', gap: 1.25 }}
                  >
                    <SymbolBox>
                      <WorkspaceSymbol tool={item.tool} />
                    </SymbolBox>
                    <Box sx={{ minWidth: 0, flex: 1 }}>
                      <Typography sx={{ fontWeight: 700 }}>
                        {item.title}
                      </Typography>
                      <Typography variant="body2" color="text.secondary">
                        {t(`center.workspace.${item.tool}`)}
                      </Typography>
                    </Box>
                    <Tooltip title={pin}>
                      <IconButton
                        aria-label={pin}
                        disabled={busy}
                        size="small"
                        onClick={() =>
                          update((current) =>
                            current.map((entry) =>
                              entry === item
                                ? { ...entry, favorite: !entry.favorite }
                                : entry,
                            ),
                          )
                        }
                      >
                        {item.favorite ? (
                          <StarRounded color="primary" />
                        ) : (
                          <StarOutlineRounded />
                        )}
                      </IconButton>
                    </Tooltip>
                  </Stack>
                  {item.location && (
                    <Typography
                      noWrap
                      title={item.location}
                      variant="body2"
                      color="text.secondary"
                    >
                      {item.location}
                    </Typography>
                  )}
                  {recent && item.opened && (
                    <Typography variant="caption" color="text.secondary">
                      {new Date(item.opened).toLocaleString(i18n.language)}
                    </Typography>
                  )}
                  <Stack direction="row" sx={{ gap: 0.5 }}>
                    <IconButton
                      size="small"
                      disabled={busy}
                      aria-label={t('center.edit')}
                      onClick={() => setEditing(item)}
                    >
                      <EditOutlined fontSize="small" />
                    </IconButton>
                    <IconButton
                      size="small"
                      disabled={busy}
                      aria-label={t('center.remove')}
                      onClick={() => setRemoving(item)}
                    >
                      <DeleteOutlineRounded fontSize="small" />
                    </IconButton>
                    <Button
                      sx={{ ml: 'auto' }}
                      size="small"
                      disabled={busy}
                      variant="outlined"
                      endIcon={<ArrowOutwardRounded />}
                      onClick={() => openWorkspace(item)}
                    >
                      {t('center.open')}
                    </Button>
                  </Stack>
                </Stack>
              </Panel>
            )
          })}
        </CardGrid>
        <Typography variant="caption" color="text.secondary">
          {t('center.workspace.count')}
        </Typography>
      </Stack>
      {(editing || (params.has('new') && rows.length < 48)) && (
        <Editor
          item={editing}
          close={() => {
            setEditing(null)
            setParams({}, { replace: true })
          }}
        />
      )}
      {removing && (
        <Dialog open onClose={() => setRemoving(undefined)}>
          <DialogTitle>{t('center.workspace.remove')}</DialogTitle>
          <DialogContent>{t('center.workspace.dataHint')}</DialogContent>
          <DialogActions>
            <Button onClick={() => setRemoving(undefined)}>
              {t('center.cancel')}
            </Button>
            <Button
              color="error"
              onClick={() => {
                if (
                  update((items) => items.filter((item) => item !== removing))
                )
                  setRemoving(undefined)
              }}
            >
              {t('center.remove')}
            </Button>
          </DialogActions>
        </Dialog>
      )}
    </BasePage>
  )
}
