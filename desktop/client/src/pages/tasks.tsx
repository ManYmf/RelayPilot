import {
  AssignmentOutlined,
  ChevronRightRounded,
  ClearAllRounded,
  DnsOutlined,
  ExploreOutlined,
  FolderOpenOutlined,
  ForkRightOutlined,
  HealthAndSafetyOutlined,
  ExtensionOutlined,
  HubOutlined,
  SchoolOutlined,
} from '@mui/icons-material'
import {
  Badge,
  Box,
  Button,
  Chip,
  Divider,
  Paper,
  Stack,
  Typography,
} from '@mui/material'
import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { BasePage } from '@/components/base'
import { useVisibility } from '@/hooks/use-visibility'
import { clearFinishedTasks, type Task, useTasks } from '@/store/tasks'

import { navigationItems } from './_navigation-meta'

const sources = {
  components: ExtensionOutlined,
  mesh: HubOutlined,
  campus: SchoolOutlined,
  profiles: DnsOutlined,
  scenes: ExploreOutlined,
  workspace: FolderOpenOutlined,
  rules: ForkRightOutlined,
  diagnostics: HealthAndSafetyOutlined,
}

const products = {
  tailscale: 'Tailscale',
  campus: 'aTrust',
  code: 'VS Code',
  extension: 'Remote - SSH',
}

function sourceOf(kind: Task['kind']) {
  if (kind === 'restore') return 'scenes'
  if (
    kind === 'scenes' ||
    kind === 'workspace' ||
    kind === 'rules' ||
    kind === 'diagnostics'
  )
    return kind
  if (kind.startsWith('mesh')) return 'mesh'
  if (kind.startsWith('campus')) return 'campus'
  if (kind.startsWith('profile')) return 'profiles'
  return 'components'
}

function isActive(task: Task) {
  return task.finishedAt === undefined
}

function statusColor({ status }: Task) {
  switch (status) {
    case 'queued':
    case 'running':
      return 'primary'
    case 'completed':
    case 'upToDate':
      return 'success'
    case 'failed':
      return 'error'
    case 'cancelled':
      return 'default'
    default:
      return 'warning'
  }
}

export function TasksIcon({ colorful = false }: { colorful?: boolean }) {
  const count = useTasks().filter(isActive).length
  return (
    <Badge
      badgeContent={count}
      color="primary"
      max={9}
      sx={{
        '& .MuiBadge-badge': {
          fontSize: 10,
          minWidth: 16,
          height: 16,
          px: 0.5,
        },
      }}
    >
      <AssignmentOutlined color={colorful ? 'primary' : 'inherit'} />
    </Badge>
  )
}

function TaskRow({
  task,
  clock,
  now,
}: {
  task: Task
  clock: Intl.DateTimeFormat
  now: number
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { component, status, kind, createdAt, startedAt } = task
  const source = sourceOf(kind)
  const Icon = sources[source]
  const destination = navigationItems[source]
  const name =
    component === 'sshClient' || component === 'sshServer'
      ? t(`connections.tools.name.${component}`)
      : component && products[component]
  const elapsed = Math.max(0, now - (startedAt ?? createdAt))
  const seconds = Math.floor(elapsed / 1000)
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  const detail =
    status === 'failed' ||
    status === 'busy' ||
    status === 'partial' ||
    status === 'confirming'
      ? t(`connections.tasks.detail.${status}`)
      : status === 'restartRequired' ||
          status === 'unverified' ||
          status === 'openedSettings'
        ? t(`connections.tools.outcome.${status}`)
        : null

  return (
    <Box
      sx={{
        display: 'grid',
        gridTemplateColumns: '32px minmax(0, 1fr)',
        alignItems: 'center',
        gap: '4px 12px',
        px: 1.75,
        py: 1.5,
        '@container (min-width: 485px)': {
          gridTemplateColumns: '32px minmax(0, 1fr) auto',
        },
      }}
    >
      <Box
        sx={{
          display: 'grid',
          placeItems: 'center',
          bgcolor: 'action.hover',
          color: 'primary.main',
          height: 32,
          borderRadius: 1.5,
        }}
      >
        <Icon fontSize="small" />
      </Box>
      <Box>
        <Box
          sx={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 1,
            alignItems: 'center',
          }}
        >
          <Typography
            component="h2"
            variant="subtitle2"
            sx={{ fontWeight: 650 }}
          >
            {t(`connections.tasks.kind.${kind}`)}
            {name && ` ${name}`}
          </Typography>
          <Chip
            size="small"
            color={statusColor(task)}
            label={t(`connections.tasks.status.${status}`)}
            variant={status === 'running' ? 'filled' : 'outlined'}
            sx={{ fontSize: 12, height: 21 }}
          />
        </Box>
        <Typography
          variant="caption"
          color="text.secondary"
          sx={{ fontVariantNumeric: 'tabular-nums' }}
        >
          {clock.format(createdAt)} ·{' '}
          {t(
            status === 'queued'
              ? 'connections.tasks.waiting'
              : 'connections.tasks.duration',
            { time },
          )}
        </Typography>
        {detail && (
          <Typography variant="body2" color="text.secondary">
            {detail}
          </Typography>
        )}
      </Box>
      <Button
        size="small"
        endIcon={<ChevronRightRounded />}
        sx={{
          gridColumn: 2,
          justifySelf: 'start',
          textTransform: 'none',
          '@container (min-width: 485px)': { gridColumn: 3 },
        }}
        onClick={() => navigate(destination.path)}
      >
        {t(destination.label)}
      </Button>
    </Box>
  )
}

function ActiveRows({
  tasks,
  clock,
}: {
  tasks: readonly Task[]
  clock: Intl.DateTimeFormat
}) {
  const visible = useVisibility()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!visible) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [visible])
  return (
    <Stack divider={<Divider />}>
      {tasks.map((task) => (
        <TaskRow key={task.id} task={task} clock={clock} now={now} />
      ))}
    </Stack>
  )
}

const filters = ['all', 'active', 'attention', 'finished'] as const

export default function TasksPage() {
  const { t, i18n } = useTranslation()
  const tasks = useTasks()
  const [filter, setFilter] = useState<(typeof filters)[number]>('all')
  const active = tasks.filter(isActive)
  const finished = tasks.filter((task) => !isActive(task))
  const attention = tasks.filter((task) =>
    ['warning', 'error'].includes(statusColor(task)),
  )
  const counts = {
    all: tasks.length,
    active: active.length,
    attention: attention.length,
    finished: finished.length,
  }
  const selected = filter === 'attention' ? attention : tasks
  const running = filter === 'finished' ? [] : selected.filter(isActive)
  const history =
    filter === 'active' ? [] : selected.filter((task) => !isActive(task))
  const clock = useMemo(
    () =>
      new Intl.DateTimeFormat(
        i18n.language === 'zhtw'
          ? 'zh-TW'
          : i18n.language === 'jp'
            ? 'ja'
            : i18n.language,
        {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        },
      ),
    [i18n.language],
  )

  return (
    <BasePage
      title={t(navigationItems.tasks.label)}
      contentStyle={{
        padding: '6px 8px 12px',
        boxSizing: 'border-box',
        containerType: 'inline-size',
      }}
      header={
        <Button
          size="small"
          disabled={!finished.length}
          startIcon={<ClearAllRounded />}
          onClick={clearFinishedTasks}
          sx={{ textTransform: 'none' }}
        >
          {t('connections.tasks.clear')}
        </Button>
      }
    >
      <Stack spacing={1.5} sx={{ overflowWrap: 'anywhere' }}>
        <Typography variant="body2" color="text.secondary">
          {t('connections.tasks.hint')}
        </Typography>
        <Box sx={{ display: 'flex', gap: 0.75, flexWrap: 'wrap' }}>
          {filters.map((key) => (
            <Chip
              key={key}
              clickable
              aria-pressed={filter === key}
              label={`${t(`connections.tasks.filter.${key}`)}  ${counts[key]}`}
              color={filter === key ? 'primary' : 'default'}
              variant={filter === key ? 'filled' : 'outlined'}
              size="small"
              onClick={() => setFilter(key)}
            />
          ))}
        </Box>
        <Stack
          component={Paper}
          variant="outlined"
          sx={{ borderRadius: 2 }}
          divider={<Divider />}
        >
          {!!running.length && <ActiveRows tasks={running} clock={clock} />}
          {history.map((task) => (
            <TaskRow
              task={task}
              key={task.id}
              clock={clock}
              now={task.finishedAt ?? task.createdAt}
            />
          ))}
          {!counts[filter] && (
            <Stack
              role="status"
              spacing={1}
              sx={{ alignItems: 'center', textAlign: 'center', p: 4 }}
            >
              <AssignmentOutlined fontSize="large" color="disabled" />
              <Typography variant="subtitle2">
                {t(
                  tasks.length
                    ? 'connections.tasks.noMatch'
                    : 'connections.tasks.empty',
                )}
              </Typography>
              {!tasks.length && (
                <Typography
                  variant="body2"
                  color="text.secondary"
                  sx={{ maxWidth: 380 }}
                >
                  {t('connections.tasks.emptyHint')}
                </Typography>
              )}
            </Stack>
          )}
        </Stack>
      </Stack>
    </BasePage>
  )
}
