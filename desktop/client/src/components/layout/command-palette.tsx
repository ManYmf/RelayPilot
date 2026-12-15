import { LayersOutlined, SearchRounded } from '@mui/icons-material'
import {
  Box,
  ButtonBase,
  Dialog,
  Divider,
  InputBase,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Typography,
} from '@mui/material'
import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { WorkspaceSymbol } from '@/components/center/workspace-launch'
import { navItems } from '@/pages/_navigation'
import { openWorkspace } from '@/services/workspaces'
import { allScenes, requestScene, sceneStore } from '@/store/scenes'
import { byRecent, workspaces } from '@/store/workspaces'

type Command = {
  id: string
  name: string
  section: string
  icon: ReactNode
  run: () => void
}

function Commands({ close }: { close: () => void }) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [text, setText] = useState('')
  const [index, setIndex] = useState(0)
  const id = useId()
  const selectedRef = useRef<HTMLDivElement>(null)
  const scenes = sceneStore.useValue()
  const items = workspaces.useValue()
  const commands: Command[] = [
    ...navItems.map((page) => ({
      id: page.path,
      name: t(page.label),
      section: t('center.pages'),
      icon: page.icon[0],
      run: () => void navigate(page.path),
    })),
    ...allScenes(scenes).map((scene) => ({
      id: 'scene-' + scene.id,
      name: scene.preset ? t(`center.scene.${scene.preset}`) : scene.name,
      section: t('center.scenes.switch'),
      icon: <LayersOutlined />,
      run: () => requestScene({ type: 'scene', scene }),
    })),
    ...byRecent(items).map((item) => ({
      id: 'work-' + item.id,
      name: item.title,
      section: t(`center.workspace.${item.tool}`),
      icon: <WorkspaceSymbol tool={item.tool} />,
      run: () => void openWorkspace(item),
    })),
  ]
  const clean = (str: string) => str.replace(/\s+/g, '').toLocaleLowerCase()
  const query = clean(text)
  const results = commands.filter((item) =>
    clean(
      item.name +
        ' ' +
        item.section +
        ' ' +
        (item.id.startsWith('/') ? item.id : ''),
    ).includes(query),
  )
  const position = Math.min(index, results.length - 1)
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: 'nearest' })
  }, [position, query])
  const choose = (item: Command) => {
    close()
    item.run()
  }
  return (
    <>
      <InputBase
        startAdornment={
          <SearchRounded sx={{ mr: 1.5, color: 'text.secondary' }} />
        }
        sx={{ p: 2.25 }}
        autoFocus
        value={text}
        placeholder={t('center.findHint')}
        inputProps={{
          role: 'combobox',
          'aria-label': t('center.find'),
          'aria-expanded': true,
          'aria-controls': id,
          'aria-activedescendant':
            position < 0 ? undefined : id + '-' + position,
        }}
        onChange={(event) => {
          setText(event.target.value)
          setIndex(0)
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !results.length) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            setIndex(
              (position + (event.key === 'ArrowUp' ? -1 : 1) + results.length) %
                results.length,
            )
          } else if (event.key === 'Enter') {
            event.preventDefault()
            choose(results[position])
          }
        }}
      />
      <Divider />
      <List
        component="div"
        role="listbox"
        id={id}
        sx={{ p: 1.25, overflowY: 'auto', maxHeight: '50vh' }}
      >
        {results.map((item, i) => (
          <ListItemButton
            key={item.id}
            id={id + '-' + i}
            role="option"
            tabIndex={-1}
            ref={i === position ? selectedRef : undefined}
            aria-selected={i === position}
            selected={i === position}
            onClick={() => choose(item)}
            sx={{ borderRadius: 1.75, py: 0.6, gap: 1 }}
          >
            <ListItemIcon
              sx={{
                minWidth: 26,
                color: i === position ? 'primary.main' : 'text.secondary',
              }}
            >
              {item.icon}
            </ListItemIcon>
            <ListItemText
              primary={item.name}
              sx={{ overflowWrap: 'anywhere' }}
            />
            <Typography variant="caption" color="text.secondary">
              {item.section}
            </Typography>
          </ListItemButton>
        ))}
        {!results.length && (
          <Typography color="text.secondary" sx={{ p: 2 }}>
            {t('center.noResults')}
          </Typography>
        )}
      </List>
      <Divider />
      <Box
        sx={{
          px: 2.5,
          py: 1.25,
          color: 'text.secondary',
          typography: 'caption',
        }}
      >
        ↑ ↓ &nbsp;{t('center.select')}&emsp;↵ &nbsp;{t('center.run')}&emsp;Esc
        &nbsp;
        {t('center.close')}
      </Box>
    </>
  )
}

export function CommandPalette({ collapsed }: { collapsed: boolean }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== 'k' ||
        event.repeat ||
        event.isComposing
      )
        return
      event.preventDefault()
      if (open) setOpen(false)
      else if (!document.querySelector('[role="dialog"],[role="alertdialog"]'))
        setOpen(true)
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [open])
  return (
    <>
      <ButtonBase
        sx={{
          mx: collapsed ? 1.75 : 1.5,
          mb: 0.5,
          px: 1.1,
          py: 0.85,
          gap: 0.9,
          border: '1px solid',
          borderColor: 'divider',
          borderRadius: 2,
          backgroundColor: 'action.hover',
          color: 'text.secondary',
          fontSize: 12,
          flexShrink: 0,
          '&:hover': { bgcolor: 'action.selected' },
        }}
        title={t('center.find') + ' (Ctrl+K)'}
        aria-label={t('center.find')}
        aria-keyshortcuts="Control+k"
        onClick={() => setOpen(true)}
      >
        <SearchRounded fontSize="small" />
        {!collapsed && (
          <>
            {t('center.find')}
            <Box
              component="kbd"
              sx={{ ml: 'auto', fontFamily: 'inherit', fontSize: 11 }}
            >
              Ctrl K
            </Box>
          </>
        )}
      </ButtonBase>
      <Dialog
        open={open}
        fullWidth
        maxWidth="sm"
        onClose={() => setOpen(false)}
        aria-label={t('center.find')}
        slotProps={{
          paper: {
            sx: { alignSelf: 'flex-start', mt: '12vh', borderRadius: 3 },
          },
        }}
      >
        {open && <Commands close={() => setOpen(false)} />}
      </Dialog>
    </>
  )
}
