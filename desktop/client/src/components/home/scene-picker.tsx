import {
  ExpandMoreRounded,
  LayersOutlined,
  SettingsOutlined,
} from '@mui/icons-material'
import { Button, Divider, ListItemIcon, Menu, MenuItem } from '@mui/material'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import {
  allScenes,
  requestScene,
  sceneStore,
  useSceneSession,
} from '@/store/scenes'

export function ScenePicker() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const data = sceneStore.useValue()
  const { applying } = useSceneSession()
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const list = allScenes(data)
  const last = list.find((s) => data.last === s.id)
  const title = last
    ? t('center.home.label', {
        name: last.preset ? t(`center.scene.${last.preset}`) : last.name,
      })
    : t('center.home.quick')
  return (
    <>
      <Button
        startIcon={<LayersOutlined />}
        endIcon={<ExpandMoreRounded />}
        size="small"
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        disabled={applying}
        onClick={(e) => setAnchor(e.currentTarget)}
        sx={{
          color: '#d8fbec',
          fontSize: 12.5,
          fontWeight: 600,
          textTransform: 'none',
          minWidth: 0,
          maxWidth: '100%',
          px: 1.5,
          py: 0.45,
          borderRadius: 999,
          backgroundColor: 'rgba(202, 245, 224, 0.11)',
          border: '1px solid rgba(202, 245, 224, 0.25)',
          backdropFilter: 'blur(10px)',
          boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.14)',
          transition:
            'background-color 180ms ease, border-color 180ms ease, transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
          '&:hover': {
            backgroundColor: 'rgba(202, 245, 224, 0.19)',
            borderColor: 'rgba(202, 245, 224, 0.45)',
            transform: 'translateY(-1px)',
          },
          '& span:nth-of-type(2)': {
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          },
        }}
      >
        <span>{title}</span>
      </Button>
      <Menu
        open={!!anchor}
        anchorEl={anchor}
        onClose={() => setAnchor(null)}
        slotProps={{
          paper: { sx: { maxWidth: 360, minWidth: 195, maxHeight: '70vh' } },
        }}
      >
        {list.map((scene) => (
          <MenuItem
            key={scene.id}
            sx={{ overflowWrap: 'anywhere', whiteSpace: 'normal' }}
            onClick={() => {
              setAnchor(null)
              requestScene({ type: 'scene', scene })
            }}
          >
            {scene.preset ? t(`center.scene.${scene.preset}`) : scene.name}
          </MenuItem>
        ))}
        <Divider />
        <MenuItem
          onClick={() => {
            setAnchor(null)
            void navigate('/scenes')
          }}
        >
          <ListItemIcon>
            <SettingsOutlined fontSize="small" />
          </ListItemIcon>
          {t('center.scenes.manage')}
        </MenuItem>
      </Menu>
    </>
  )
}
