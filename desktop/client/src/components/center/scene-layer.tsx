import { ArrowForwardRounded, SyncRounded } from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  LinearProgress,
  Snackbar,
  Stack,
  Typography,
} from '@mui/material'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { navigationItems } from '@/pages/_navigation-meta'
import type { NetworkChange } from '@/services/bindings'
import { showNotice } from '@/services/notice-service'
import { monitorSceneTriggers } from '@/services/scene-triggers'
import { applyScene, previewScene, type SceneResult } from '@/services/scenes'
import {
  requestScene,
  sceneById,
  type SceneRequest,
  sceneStore,
  setSceneSession,
  useSceneSession,
} from '@/store/scenes'
import type { Blocker, ScenePlan } from '@/utils/scene-plan'

const links = {
  profile: 'profiles',
  changed: 'profiles',
  account: 'mesh',
  stale: 'diagnostics',
  owner: 'diagnostics',
  core: 'diagnostics',
  tun: 'settings',
  login: 'mesh',
  mesh: 'mesh',
  conflict: 'mesh',
  campus: 'components',
} as const satisfies Record<Blocker, keyof typeof navigationItems>

function Value({ value }: { value: NetworkChange[keyof NetworkChange] }) {
  const { t } = useTranslation()
  if (value === null) return t('center.unknown')
  if (typeof value === 'object')
    return t('center.line.weightSummary', value.custom)
  if (typeof value === 'boolean') return t(value ? 'center.on' : 'center.off')
  if (value === 'rule' || value === 'global' || value === 'direct')
    return t(`center.mode.${value}`)
  return t(`center.strategy.${value}`)
}

function Preview({
  request,
  applying,
}: {
  request: SceneRequest
  applying: boolean
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [revision, setRevision] = useState(0)
  const [preview, setPreview] = useState<ScenePlan | null>()
  const [failure, setFailure] = useState<SceneResult>()
  useEffect(() => {
    let mounted = true
    void previewScene(request).then(
      (plan) => {
        if (mounted) setPreview(plan)
      },
      () => {
        if (mounted) setPreview(null)
      },
    )
    return () => {
      mounted = false
    }
  }, [request, revision])
  const refresh = () => {
    setPreview(undefined)
    setFailure(undefined)
    setRevision((n) => n + 1)
  }
  const close = () => setSceneSession({ request: null })
  const confirm = async () => {
    if (!preview || applying) return
    const status = await applyScene(request, preview)
    if (status === 'applied') {
      showNotice.success('center.result.applied')
      close()
    } else setFailure(status)
  }
  const name =
    request.type === 'scene'
      ? request.scene.preset
        ? t(`center.scene.${request.scene.preset}`)
        : request.scene.name
      : request.type === 'restore'
        ? t('center.scenes.restore')
        : request.type === 'repair'
          ? t('center.scenes.repair')
          : t('center.field.strategy')
  return (
    <Dialog
      open
      fullWidth
      maxWidth="xs"
      onClose={applying ? undefined : close}
      aria-labelledby="preview-title"
    >
      <DialogTitle id="preview-title" sx={{ overflowWrap: 'anywhere' }}>
        {name}
        <Typography component="div" variant="body2" color="text.secondary">
          {t('center.preview')}
        </Typography>
      </DialogTitle>
      <DialogContent>
        <Stack sx={{ gap: 1.5 }}>
          {!sceneStore.readable && (
            <Alert severity="warning">{t('center.storageRead')}</Alert>
          )}
          {preview === undefined && (
            <>
              <LinearProgress />
              {t('center.wait')}
            </>
          )}
          {preview === null && (
            <Alert severity="error">{t('center.fetchError')}</Alert>
          )}
          {preview && (
            <>
              {preview.blocked.map((key) => {
                const page = navigationItems[links[key]]
                return (
                  <Alert
                    key={key}
                    severity="warning"
                    action={
                      <Button
                        color="inherit"
                        size="small"
                        onClick={() => {
                          close()
                          void navigate(page.path)
                        }}
                      >
                        {t(page.label)}
                      </Button>
                    }
                  >
                    {t(`center.block.${key}`)}
                  </Alert>
                )
              })}
              {preview.changes.length ? (
                <Box
                  sx={{
                    display: 'grid',
                    gridTemplateColumns:
                      'minmax(0,1fr) fit-content(26%) 18px fit-content(26%)',
                    alignItems: 'center',
                    gap: 1.25,
                    typography: 'body2',
                    overflowWrap: 'anywhere',
                    py: 1.75,
                    px: 1.5,
                    bgcolor: 'action.hover',
                    borderRadius: 2,
                  }}
                >
                  <Box />
                  <Typography variant="caption">
                    {t('center.scenes.current')}
                  </Typography>
                  <Box />
                  <Typography variant="caption">
                    {t('center.scenes.next')}
                  </Typography>
                  {preview.changes.map((key) => (
                    <Box key={key} sx={{ display: 'contents' }}>
                      <Box>{t(`center.field.${key}`)}</Box>
                      <Box sx={{ color: 'text.secondary' }}>
                        <Value value={preview.inverse[key]} />
                      </Box>
                      <ArrowForwardRounded
                        sx={{ fontSize: 15, color: 'text.disabled' }}
                      />
                      <Box sx={{ color: 'primary.main', fontWeight: 700 }}>
                        <Value value={preview.change[key]} />
                      </Box>
                    </Box>
                  ))}
                </Box>
              ) : (
                !preview.blocked.length && (
                  <Alert severity="success">
                    {t('center.scenes.noChange')}
                  </Alert>
                )
              )}
              {preview.mismatch && (
                <Alert severity="warning">{t('center.scenes.mismatch')}</Alert>
              )}
              {preview.changes.some((field) =>
                ['mesh', 'tun', 'mode', 'proxy'].includes(field),
              ) && (
                <Alert severity="warning">
                  {t('center.scenes.disconnect')}
                </Alert>
              )}
              {preview.changes.includes('campusAuto') && (
                <Typography variant="body2" color="text.secondary">
                  {t('center.scenes.campus')}
                </Typography>
              )}
              {preview.change.strategy && !preview.before.smartGroup && (
                <Typography variant="body2" color="text.secondary">
                  {t('center.scenes.disabled')}
                </Typography>
              )}
              {!!preview.changes.length &&
                !preview.blocked.length &&
                !applying && (
                  <Typography variant="caption" color="text.secondary">
                    {t('center.scenes.saveFirst')}
                  </Typography>
                )}
            </>
          )}
          {applying && (
            <>
              <LinearProgress />
              {t('center.scenes.working')}
            </>
          )}
          {failure && (
            <Alert severity={failure === 'review' ? 'error' : 'warning'}>
              {t(`center.result.${failure}`)}
            </Alert>
          )}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap' }}>
        <Button
          startIcon={<SyncRounded />}
          disabled={applying || preview === undefined}
          onClick={refresh}
        >
          {t('center.refresh')}
        </Button>
        <Box sx={{ flex: 1 }} />
        <Button disabled={applying} onClick={close}>
          {t('center.close')}
        </Button>
        <Button
          variant="contained"
          onClick={confirm}
          disabled={
            applying ||
            !sceneStore.readable ||
            !!failure ||
            !preview?.changes.length ||
            !!preview.blocked.length
          }
        >
          {t('center.apply')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

export function SceneLayer() {
  const { t } = useTranslation()
  const { triggers, history } = sceneStore.useValue()
  const { suggestion, request, applying } = useSceneSession()
  const scene = suggestion && sceneById(suggestion.scene)
  const navigate = useNavigate()
  useEffect(() => monitorSceneTriggers(triggers), [triggers])
  const [dismissed, setDismissed] = useState<number>()
  const pending = !applying && history.find((row) => row.status !== 'applied')
  if (request) return <Preview request={request} applying={applying} />
  if (pending && dismissed !== pending.time)
    return (
      <Snackbar
        open
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert severity="warning" onClose={() => setDismissed(pending.time)}>
          {t('center.scenes.review')}
          <Button
            color="inherit"
            size="small"
            onClick={() => {
              setDismissed(pending.time)
              void navigate('/scenes?tab=history')
            }}
          >
            {t('center.scenes.history')}
          </Button>
        </Alert>
      </Snackbar>
    )
  if (!scene) return null
  return (
    <Snackbar open anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}>
      <Alert
        severity="info"
        onClose={() => setSceneSession({ suggestion: null })}
      >
        {t('center.trigger.suggest', {
          name: scene.preset ? t(`center.scene.${scene.preset}`) : scene.name,
        })}
        <Button
          color="inherit"
          size="small"
          onClick={() => requestScene({ type: 'scene', scene })}
        >
          {t('center.preview')}
        </Button>
      </Alert>
    </Snackbar>
  )
}
