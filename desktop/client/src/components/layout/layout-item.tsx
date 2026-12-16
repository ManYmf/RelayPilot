import {
  alpha,
  ListItem,
  ListItemButton,
  ListItemIcon,
  ListItemText,
} from '@mui/material'
import type { ReactNode } from 'react'
import { useMatch, useNavigate, useResolvedPath } from 'react-router'

import type { SortableItemRenderProps } from '@/components/base/sortable-item'
import { useVerge } from '@/hooks/use-verge'

interface Props {
  to: string
  children: string
  icon: ReactNode[]
  sortable?: SortableItemRenderProps
}
export const LayoutItem = (props: Props) => {
  const { to, children, icon, sortable } = props
  const { verge } = useVerge()
  const { menu_icon } = verge ?? {}
  const navCollapsed = verge?.collapse_navbar ?? false
  const resolved = useResolvedPath(to)
  const match = useMatch({ path: resolved.pathname, end: true })
  const navigate = useNavigate()

  const effectiveMenuIcon =
    navCollapsed && menu_icon === 'disable' ? 'monochrome' : menu_icon

  return (
    <ListItem
      ref={sortable?.ref}
      style={sortable?.style}
      sx={{ py: 0.5, maxWidth: 250, mx: 'auto', padding: '1px 0px' }}
    >
      <ListItemButton
        ref={sortable?.handleRef}
        selected={!!match}
        aria-current={match ? 'page' : undefined}
        sx={[
          {
            position: 'relative',
            borderRadius: 2.25,
            minHeight: 36,
            '@media (max-height:920px)': {
              minHeight: 32,
              '& .MuiListItemText-root': { my: 0.15 },
            },
            paddingY: 0.25,
            '& .MuiListItemIcon-root': { minWidth: 32 },
            '& .MuiSvgIcon-root': {
              fontSize: 20,
              transition:
                'transform 200ms cubic-bezier(0.22, 1, 0.36, 1), color 200ms ease, filter 200ms ease',
            },
            marginLeft: 1.25,
            paddingLeft: 1.1,
            paddingRight: 1,
            marginRight: 1.25,
            cursor: 'pointer',
            border: '1px solid transparent',
            transition:
              'background 200ms ease, border-color 200ms ease, box-shadow 200ms ease, transform 180ms cubic-bezier(0.22, 1, 0.36, 1)',
            '& .MuiListItemText-primary': {
              color: 'text.primary',
              fontSize: 13.5,
              fontWeight: match ? 700 : 500,
              letterSpacing: '-0.01em',
            },
          },
          ({ palette: { mode, primary } }) => {
            const isDark = mode === 'dark'
            const activeBg = isDark
              ? `linear-gradient(95deg, ${alpha(primary.main, 0.24)} 0%, ${alpha(primary.main, 0.09)} 100%)`
              : `linear-gradient(95deg, ${alpha(primary.main, 0.16)} 0%, ${alpha(primary.main, 0.05)} 100%)`
            const activeHoverBg = isDark
              ? `linear-gradient(95deg, ${alpha(primary.main, 0.3)} 0%, ${alpha(primary.main, 0.12)} 100%)`
              : `linear-gradient(95deg, ${alpha(primary.main, 0.21)} 0%, ${alpha(primary.main, 0.08)} 100%)`
            const activeBorder = isDark
              ? alpha(primary.main, 0.32)
              : alpha(primary.main, 0.22)
            const color = isDark ? '#f4fffc' : primary.dark

            return {
              '&:hover': {
                backgroundColor: isDark
                  ? alpha(primary.main, 0.1)
                  : alpha(primary.main, 0.07),
                '& .MuiSvgIcon-root': {
                  transform: 'scale(1.06)',
                },
              },
              '&.Mui-selected': {
                background: activeBg,
                borderColor: activeBorder,
                boxShadow: isDark
                  ? `0 6px 18px -10px ${alpha(primary.main, 0.55)}, inset 0 1px 0 rgba(255, 255, 255, 0.08)`
                  : `0 6px 16px -10px ${alpha(primary.main, 0.35)}, inset 0 1px 0 rgba(255, 255, 255, 0.85)`,
                ...(!navCollapsed && {
                  '&::before': {
                    content: '""',
                    position: 'absolute',
                    left: 0,
                    top: '22%',
                    bottom: '22%',
                    width: 3,
                    borderRadius: '0 999px 999px 0',
                    background: `linear-gradient(180deg, ${primary.light}, ${primary.main})`,
                    boxShadow: `0 0 10px ${alpha(primary.main, 0.72)}`,
                  },
                }),
              },
              '&.Mui-selected:hover': {
                background: activeHoverBg,
              },
              '&.Mui-selected .MuiListItemText-primary': { color },
              '&.Mui-selected .MuiListItemIcon-root': {
                color: isDark ? primary.light : primary.main,
                filter: isDark
                  ? `drop-shadow(0 0 8px ${alpha(primary.main, 0.45)})`
                  : 'none',
              },
            }
          },
        ]}
        title={navCollapsed ? children : undefined}
        aria-label={navCollapsed ? children : undefined}
        onClick={() => navigate(to)}
      >
        {(effectiveMenuIcon === 'monochrome' || !effectiveMenuIcon) && (
          <ListItemIcon
            sx={{
              color: 'text.secondary',
              marginLeft: '6px',
              minWidth: 36,
              cursor: 'inherit',
            }}
          >
            {icon[0]}
          </ListItemIcon>
        )}
        {effectiveMenuIcon === 'colorful' && (
          <ListItemIcon sx={{ cursor: 'inherit' }}>{icon[1]}</ListItemIcon>
        )}
        <ListItemText
          sx={{
            textAlign: 'start',
            marginLeft: effectiveMenuIcon === 'disable' ? 2 : 0,
          }}
          primary={children}
        />
      </ListItemButton>
    </ListItem>
  )
}
