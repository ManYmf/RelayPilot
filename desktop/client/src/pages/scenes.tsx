import {
  AddRounded,
  ArrowForwardRounded,
  AutoAwesomeOutlined,
  CodeRounded,
  ContentCopyOutlined,
  DeleteOutlineRounded,
  EditOutlined,
  HistoryRounded,
  LanguageRounded,
  SchoolOutlined,
  SportsEsportsOutlined,
  WorkOutlineRounded,
  EnergySavingsLeafOutlined,
} from '@mui/icons-material'
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogTitle,
  Divider,
  IconButton,
  Stack,
  Tab,
  Tabs,
  Tooltip,
  Typography,
} from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useSearchParams } from 'react-router'

import { BasePage } from '@/components/base'
import { CardGrid, Panel, SymbolBox } from '@/components/center/panel'
import { SceneEditor } from '@/components/center/scene-editor'
import { SceneTriggers } from '@/components/center/scene-triggers'
import { showNotice } from '@/services/notice-service'
import {
  allScenes,
  removeScene,
  requestScene,
  sceneStore,
  useSceneSession,
} from '@/store/scenes'
import { fields, type Scene } from '@/utils/scene-plan'

import { navigationItems } from './_navigation-meta'

const icons = {
  daily: LanguageRounded,
  research: WorkOutlineRounded,
  development: CodeRounded,
  gaming: SportsEsportsOutlined,
  campus: SchoolOutlined,
  economy: EnergySavingsLeafOutlined,
}

function SceneCard({
  scene,
  edit,
  remove,
}: {
  scene: Scene
  edit: () => void
  remove: () => void
}) {
  const { t } = useTranslation()
  const { last, custom } = sceneStore.useValue()
  const { applying } = useSceneSession()
  const Icon = scene.preset ? icons[scene.preset] : AutoAwesomeOutlined
  const name = scene.preset ? t(`center.scene.${scene.preset}`) : scene.name
  const action = scene.preset ? t('center.scenes.duplicate') : t('center.edit')
  const { change } = scene
  return (
    <Panel>
      <Stack sx={{ gap: 1.5 }}>
        <Stack sx={{ alignItems: 'center', gap: 1.25 }} direction="row">
          <SymbolBox>
            <Icon />
          </SymbolBox>
          <Typography
            sx={{ fontWeight: 700, flex: 1, minWidth: 0 }}
            component="h2"
          >
            {name}
          </Typography>
          {last === scene.id && (
            <Chip
              size="small"
              color="primary"
              variant="outlined"
              label={t('center.scenes.last')}
            />
          )}
        </Stack>
        <Stack spacing={0.6}>
          {(['proxy', 'campusAuto', 'mesh', 'strategy'] as const).map((key) => (
            <Stack
              key={key}
              direction="row"
              sx={{
                justifyContent: 'space-between',
                gap: 1,
                typography: 'body2',
              }}
            >
              <Box sx={{ color: 'text.secondary' }}>
                {t(`center.field.${key}`)}
              </Box>
              <Box sx={{ fontWeight: 500 }}>
                {change[key] === null
                  ? t('center.keep')
                  : key === 'strategy' && change.strategy
                    ? typeof change.strategy === 'string'
                      ? t(`center.strategy.${change.strategy}`)
                      : t('center.line.weightSummary', change.strategy.custom)
                    : t(change[key] ? 'center.on' : 'center.off')}
              </Box>
            </Stack>
          ))}
        </Stack>
        <Stack
          sx={{ gap: 0.5, alignItems: 'center', flexWrap: 'wrap' }}
          direction="row"
        >
          {change.mode && (
            <Chip size="small" label={t(`center.mode.${change.mode}`)} />
          )}
          {change.tun !== null && (
            <Chip
              size="small"
              label={'TUN · ' + t(change.tun ? 'center.on' : 'center.off')}
            />
          )}
          <Box sx={{ flex: 1 }} />
          {!scene.preset && (
            <IconButton
              size="small"
              aria-label={t('center.remove')}
              onClick={remove}
            >
              <DeleteOutlineRounded fontSize="small" />
            </IconButton>
          )}
          <Tooltip title={action}>
            <span>
              <IconButton
                size="small"
                aria-label={action}
                onClick={edit}
                disabled={!!scene.preset && custom.length >= 24}
              >
                {scene.preset ? (
                  <ContentCopyOutlined fontSize="small" />
                ) : (
                  <EditOutlined fontSize="small" />
                )}
              </IconButton>
            </span>
          </Tooltip>
          <Button
            size="small"
            variant="outlined"
            disabled={applying}
            endIcon={<ArrowForwardRounded />}
            onClick={() => requestScene({ type: 'scene', scene })}
          >
            {t('center.preview')}
          </Button>
        </Stack>
      </Stack>
    </Panel>
  )
}

function Recovery() {
  const { t, i18n } = useTranslation()
  const { history } = sceneStore.useValue()
  const { applying } = useSceneSession()
  return (
    <Panel
      title={t('center.scenes.history')}
      hint={t('center.scenes.historyHint')}
    >
      <Stack sx={{ gap: 1.5 }} divider={<Divider />}>
        {!history.length && (
          <Alert severity="info">{t('center.scenes.noHistory')}</Alert>
        )}
        {history.map((item) => (
          <Stack sx={{ gap: 1 }} key={item.time}>
            {item.status !== 'applied' && !applying && (
              <Alert
                severity="warning"
                action={
                  <Button
                    color="inherit"
                    size="small"
                    onClick={() => {
                      if (
                        !sceneStore.update((state) => ({
                          ...state,
                          history: state.history.map((it) =>
                            it === item ? { ...it, status: 'applied' } : it,
                          ),
                        }))
                      )
                        showNotice.error('center.noStorage')
                    }}
                  >
                    {t('center.scenes.checked')}
                  </Button>
                }
              >
                {t('center.scenes.review')}
              </Alert>
            )}
            <Stack
              sx={{ alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}
              direction="row"
            >
              <SymbolBox>
                <HistoryRounded />
              </SymbolBox>
              <Box sx={{ flex: 1, minWidth: 135 }}>
                <Typography sx={{ fontWeight: 600 }} variant="body2">
                  {new Date(item.time).toLocaleString(i18n.language)}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {fields
                    .filter((k) => item.inverse[k] !== null)
                    .map((k) => t(`center.field.${k}`))
                    .join(' · ')}
                </Typography>
              </Box>
              <Button
                size="small"
                disabled={applying}
                onClick={() =>
                  requestScene({ type: 'restore', snapshot: item })
                }
              >
                {t('center.scenes.restore')}
              </Button>
            </Stack>
          </Stack>
        ))}
      </Stack>
    </Panel>
  )
}

export default function ScenesPage() {
  const { t } = useTranslation()
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab')
  const [editor, setEditor] = useState<Scene | null>()
  const [deleting, setDeleting] = useState<Scene>()
  const data = sceneStore.useValue()
  return (
    <BasePage
      title={t(navigationItems.scenes.label)}
      contentStyle={{
        padding: '0 8px 16px',
        boxSizing: 'border-box',
        containerType: 'inline-size',
      }}
      header={
        <Button
          startIcon={<AddRounded />}
          size="small"
          variant="contained"
          onClick={() => setEditor(null)}
          disabled={data.custom.length >= 24 || !sceneStore.readable}
        >
          {t('center.scenes.new')}
        </Button>
      }
    >
      <Stack sx={{ gap: 1.5 }}>
        {!sceneStore.readable && (
          <Alert severity="warning">{t('center.storageRead')}</Alert>
        )}
        <Tabs
          value={tab === 'trigger' || tab === 'history' ? tab : 'catalog'}
          onChange={(_, value) => setParams({ tab: value })}
          variant="scrollable"
          scrollButtons="auto"
        >
          <Tab value="catalog" label={t('center.scenes.catalog')} />
          <Tab value="trigger" label={t('center.trigger.title')} />
          <Tab value="history" label={t('center.scenes.history')} />
        </Tabs>
        {tab === 'trigger' ? (
          <SceneTriggers />
        ) : tab === 'history' ? (
          <Recovery />
        ) : (
          <>
            <Typography color="text.secondary" variant="body2">
              {t('center.scenes.intro')}
            </Typography>
            <CardGrid>
              {allScenes(data).map((scene) => (
                <SceneCard
                  key={scene.id}
                  scene={scene}
                  edit={() => setEditor(scene)}
                  remove={() => setDeleting(scene)}
                />
              ))}
            </CardGrid>
          </>
        )}
      </Stack>
      {editor !== undefined && (
        <SceneEditor base={editor} close={() => setEditor(undefined)} />
      )}
      {deleting && (
        <Dialog open onClose={() => setDeleting(undefined)}>
          <DialogTitle>{t('center.scenes.delete')}</DialogTitle>
          <DialogActions>
            <Button onClick={() => setDeleting(undefined)}>
              {t('center.cancel')}
            </Button>
            <Button
              color="error"
              onClick={() => {
                if (!removeScene(deleting.id))
                  showNotice.error('center.noStorage')
                setDeleting(undefined)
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
