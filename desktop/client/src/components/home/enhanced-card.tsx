import { Box, Typography, alpha, useTheme } from '@mui/material'
import React, { forwardRef, ReactNode } from 'react'

// 自定义卡片组件接口
interface EnhancedCardProps {
  title: ReactNode
  icon: ReactNode
  action?: ReactNode
  children: ReactNode
  iconColor?: 'primary' | 'secondary' | 'error' | 'warning' | 'info' | 'success'
  minHeight?: number | string
  noContentPadding?: boolean
}

// 自定义卡片组件
export const EnhancedCard = forwardRef<HTMLElement, EnhancedCardProps>(
  (
    {
      title,
      icon,
      action,
      children,
      iconColor = 'primary',
      minHeight,
      noContentPadding = false,
    },
    ref,
  ) => {
    const theme = useTheme()
    const isDark = theme.palette.mode === 'dark'

    // 统一的标题截断样式
    const titleTruncateStyle = {
      minWidth: 0,
      maxWidth: '100%',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      display: 'block',
    }

    const accentMain = theme.palette[iconColor].main

    return (
      <Box
        sx={{
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          borderRadius: 3.5,
          border: '1px solid var(--rp-border-subtle)',
          background: 'var(--rp-surface-card)',
          backdropFilter: 'blur(14px)',
          boxShadow: 'var(--rp-shadow-card)',
          transition:
            'border-color 220ms ease, box-shadow 240ms ease, transform 220ms cubic-bezier(0.22, 1, 0.36, 1)',
          '&:hover': {
            borderColor: 'var(--rp-border-strong)',
            boxShadow: 'var(--rp-shadow-card-hover)',
          },
        }}
        ref={ref}
      >
        <Box
          sx={{
            px: 2.25,
            py: 1.25,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            borderBottom: '1px solid var(--rp-border-subtle)',
          }}
        >
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              minWidth: 0,
              flex: 1,
              overflow: 'hidden',
            }}
          >
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                borderRadius: 2,
                width: 34,
                height: 34,
                mr: 1.5,
                flexShrink: 0,
                background: isDark
                  ? `linear-gradient(135deg, ${alpha(accentMain, 0.24)} 0%, ${alpha(accentMain, 0.08)} 100%)`
                  : `linear-gradient(135deg, ${alpha(accentMain, 0.18)} 0%, ${alpha(accentMain, 0.06)} 100%)`,
                border: `1px solid ${alpha(accentMain, isDark ? 0.28 : 0.2)}`,
                boxShadow: `0 6px 14px -6px ${alpha(accentMain, isDark ? 0.52 : 0.35)}`,
                color: accentMain,
              }}
            >
              {icon}
            </Box>
            <Box sx={{ minWidth: 0, flex: 1 }}>
              {typeof title === 'string' ? (
                <Typography
                  variant="h6"
                  sx={{
                    ...titleTruncateStyle,
                    fontWeight: 700,
                    fontSize: 15.5,
                    letterSpacing: '-0.015em',
                  }}
                  title={title}
                >
                  {title}
                </Typography>
              ) : (
                <Box sx={titleTruncateStyle}>{title}</Box>
              )}
            </Box>
          </Box>
          {action && <Box sx={{ ml: 2, flexShrink: 0 }}>{action}</Box>}
        </Box>
        <Box
          sx={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            p: noContentPadding ? 0 : 2.25,
            ...(minHeight && { minHeight }),
          }}
        >
          {children}
        </Box>
      </Box>
    )
  },
)
