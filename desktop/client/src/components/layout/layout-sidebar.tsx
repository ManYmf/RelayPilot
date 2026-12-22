import { DragDropProvider, KeyboardSensor, PointerSensor } from '@dnd-kit/react'
import { ExpandLessRounded, ExpandMoreRounded } from '@mui/icons-material'
import {
  Box,
  Button,
  Divider,
  List,
  Menu,
  MenuItem,
  useMediaQuery,
} from '@mui/material'
import { Fragment, useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router'

import relayMark from '@/assets/image/relay-mark.png'
import { useNetworkCopy } from '@/hooks/use-network-copy'
import { useVerge } from '@/hooks/use-verge'
import { useNavMenuOrder } from '@/pages/_layout/hooks'
import { navItems } from '@/pages/_navigation'
import { showNotice } from '@/services/notice-service'

import { SortableItem } from '../base'

import { CommandPalette } from './command-palette'
import { LayoutItem } from './layout-item'
import { LayoutTraffic } from './layout-traffic'

type MenuContextPosition = { top: number; left: number }

interface LayoutSidebarProps {
  isDark: boolean
  isCollapsed: boolean
}

const primary = [
  '/',
  '/proxies',
  '/rules',
  '/campus',
  '/mesh',
  '/diagnostics',
  '/connections',
]
const SENSORS = [PointerSensor, KeyboardSensor]

export const LayoutSidebar = (props: LayoutSidebarProps) => {
  const { isCollapsed } = props
  const copy = useNetworkCopy()
  const { pathname } = useLocation()
  const [expanded, setExpanded] = useState<boolean>()
  const compactHeight = useMediaQuery('(max-height: 760px)')
  const { t } = useTranslation()
  const { verge, mutateVerge, patchVerge } = useVerge()
  const [menuUnlocked, setMenuUnlocked] = useState(false)
  const [menuContextPosition, setMenuContextPosition] =
    useState<MenuContextPosition | null>(null)

  const handleMenuOrderOptimisticUpdate = useCallback(
    (order: string[]) => {
      mutateVerge(
        (prev) => (prev ? { ...prev, menu_order: order } : prev),
        false,
      )
    },
    [mutateVerge],
  )

  const handleMenuOrderPersist = useCallback(
    (order: string[]) => patchVerge({ menu_order: order }),
    [patchVerge],
  )

  const {
    menuOrder,
    navItemMap,
    handleMenuDragEnd,
    isDefaultOrder,
    resetMenuOrder,
  } = useNavMenuOrder({
    enabled: menuUnlocked,
    items: navItems,
    storedOrder: verge?.menu_order,
    onOptimisticUpdate: handleMenuOrderOptimisticUpdate,
    onPersist: handleMenuOrderPersist,
  })

  const handleMenuContextMenu = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      event.preventDefault()
      event.stopPropagation()
      setMenuContextPosition({ top: event.clientY, left: event.clientX })
    },
    [],
  )

  const handleMenuContextClose = useCallback(() => {
    setMenuContextPosition(null)
  }, [])

  const handleResetMenuOrder = useCallback(() => {
    setMenuContextPosition(null)
    void resetMenuOrder()
  }, [resetMenuOrder])

  const handleUnlockMenu = useCallback(() => {
    setMenuUnlocked(true)
    setMenuContextPosition(null)
  }, [])

  const handleLockMenu = useCallback(() => {
    setMenuUnlocked(false)
    setMenuContextPosition(null)
  }, [])

  const handleToggleNavCollapsed = useCallback(() => {
    setMenuContextPosition(null)
    void patchVerge({ collapse_navbar: !isCollapsed })
  }, [isCollapsed, patchVerge])

  const home = verge?.home_cards
  const preferences =
    home && typeof home === 'object' && !Array.isArray(home) ? home : {}
  const hidden = (path: string) =>
    path === '/campus'
      ? preferences.hideCampus === true
      : path === '/mesh' && preferences.hideMesh === true
  const toggleSection = async (key: 'hideMesh' | 'hideCampus') => {
    setMenuContextPosition(null)
    try {
      await patchVerge({
        home_cards: { ...preferences, [key]: !preferences[key] },
      })
    } catch (err) {
      showNotice.error(err)
    }
  }
  const main = (
    isDefaultOrder
      ? primary
      : menuOrder.filter((path) => primary.includes(path))
  ).filter((path) => !hidden(path))
  const extra = menuOrder.filter(
    (path) => !main.includes(path) && path !== '/settings',
  )
  const open = expanded ?? extra.includes(pathname)
  const renderItem = (path: string, index: number) => {
    const item = navItemMap.get(path)
    if (!item) return null

    // A registered sortable, even a disabled one, gets the drag-and-drop ARIA
    // attributes, so screen readers announce every item as a disabled draggable.
    if (!menuUnlocked) {
      return (
        <Fragment key={item.path}>
          <LayoutItem to={item.path} icon={item.icon}>
            {t(item.label)}
          </LayoutItem>
        </Fragment>
      )
    }

    return (
      <SortableItem key={item.path} id={item.path} index={index}>
        {(sortable) => (
          <LayoutItem to={item.path} icon={item.icon} sortable={sortable}>
            {t(item.label)}
          </LayoutItem>
        )}
      </SortableItem>
    )
  }

  return (
    <div className="layout-content__left">
      {/* Logo */}
      <div className="the-logo" data-tauri-drag-region="false">
        <div
          data-tauri-drag-region="true"
          style={{
            height: '27px',
            display: 'flex',
            justifyContent: 'space-between',
          }}
        >
          <img
            className="relay-brand-mark"
            src={relayMark}
            width="32"
            height="32"
            alt=""
          />
          {!isCollapsed && (
            <Box
              component="span"
              sx={(theme) => ({
                alignSelf: 'center',
                fontWeight: 800,
                fontSize: 20,
                letterSpacing: '-0.04em',
                ml: 1,
                background:
                  theme.palette.mode === 'dark'
                    ? `linear-gradient(125deg, #f3fffc 0%, ${theme.palette.primary.main} 62%, ${theme.palette.secondary.main} 100%)`
                    : `linear-gradient(125deg, #0b2c25 0%, ${theme.palette.primary.main} 64%, ${theme.palette.secondary.main} 100%)`,
                WebkitBackgroundClip: 'text',
                WebkitTextFillColor: 'transparent',
              })}
            >
              RelayPilot
            </Box>
          )}
        </div>
      </div>

      <CommandPalette collapsed={isCollapsed} />
      {/* Edit navigation menu badge */}
      {menuUnlocked && (
        <Box
          sx={(theme) => ({
            px: 1.5,
            py: 0.75,
            mx: 'auto',
            mb: 1,
            maxWidth: 250,
            borderRadius: 1.5,
            fontSize: 12,
            fontWeight: 600,
            textAlign: 'center',
            color: theme.palette.warning.contrastText,
            bgcolor:
              theme.palette.mode === 'light'
                ? theme.palette.warning.main
                : theme.palette.warning.dark,
          })}
        >
          {t('layout.components.navigation.menu.reorderMode')}
        </Box>
      )}

      {/* Navigation menu */}
      <List className="the-menu" onContextMenu={handleMenuContextMenu}>
        <DragDropProvider sensors={SENSORS} onDragEnd={handleMenuDragEnd}>
          {menuUnlocked ? (
            menuOrder.map(renderItem)
          ) : (
            <>
              {main.map(renderItem)}
              <Divider component="li" sx={{ mx: 2.5, my: 1 }} />
              <Box component="li" sx={{ px: 1.25 }}>
                <Button
                  fullWidth
                  size="small"
                  color="inherit"
                  aria-expanded={open}
                  aria-label={copy('更多工具', 'More tools')}
                  onClick={() => setExpanded(!open)}
                  sx={{
                    minWidth: 0,
                    justifyContent: isCollapsed ? 'center' : 'space-between',
                    px: 1,
                    color: 'text.secondary',
                    textTransform: 'none',
                  }}
                >
                  {!isCollapsed && copy('更多工具', 'More tools')}
                  {open ? <ExpandLessRounded /> : <ExpandMoreRounded />}
                </Button>
              </Box>
              {open && extra.map(renderItem)}
            </>
          )}
        </DragDropProvider>
      </List>
      {!menuUnlocked && (
        <List
          className="the-menu system-menu"
          onContextMenu={handleMenuContextMenu}
        >
          {renderItem('/settings', 0)}
        </List>
      )}
      {/* Context menu */}
      <Menu
        open={Boolean(menuContextPosition)}
        onClose={handleMenuContextClose}
        anchorReference="anchorPosition"
        anchorPosition={
          menuContextPosition
            ? {
                top: menuContextPosition.top,
                left: menuContextPosition.left,
              }
            : undefined
        }
        transitionDuration={200}
        slotProps={{
          list: {
            sx: { py: 0.5 },
          },
        }}
      >
        <MenuItem onClick={() => void toggleSection('hideCampus')} dense>
          {hidden('/campus')
            ? copy('固定校园网络', 'Pin campus network')
            : copy('将校园网络移到更多工具', 'Move campus network to tools')}
        </MenuItem>
        <MenuItem onClick={() => void toggleSection('hideMesh')} dense>
          {hidden('/mesh')
            ? copy('固定远程连接', 'Pin remote access')
            : copy('将远程连接移到更多工具', 'Move remote access to tools')}
        </MenuItem>
        <MenuItem onClick={handleToggleNavCollapsed} dense>
          {isCollapsed
            ? t('layout.components.navigation.menu.expandNavBar')
            : t('layout.components.navigation.menu.collapseNavBar')}
        </MenuItem>
        <MenuItem
          onClick={menuUnlocked ? handleLockMenu : handleUnlockMenu}
          dense
        >
          {menuUnlocked
            ? t('layout.components.navigation.menu.lock')
            : t('layout.components.navigation.menu.unlock')}
        </MenuItem>
        <MenuItem
          onClick={handleResetMenuOrder}
          dense
          disabled={isDefaultOrder}
        >
          {t('layout.components.navigation.menu.restoreDefaultOrder')}
        </MenuItem>
      </Menu>

      {/* Traffic */}
      {!isCollapsed && !compactHeight && (
        <div className="the-traffic">
          <LayoutTraffic />
        </div>
      )}
    </div>
  )
}
