import { alpha, Box, Paper, Stack, Typography } from '@mui/material'
import type { ReactNode } from 'react'

export function Panel({
  title,
  action,
  children,
  hint,
}: {
  title?: ReactNode
  action?: ReactNode
  children: ReactNode
  hint?: ReactNode
}) {
  return (
    <Paper
      variant="outlined"
      sx={{
        p: 2.25,
        minWidth: 0,
        borderRadius: 3.5,
        overflowWrap: 'anywhere',
        background: 'var(--rp-surface-card)',
        backdropFilter: 'blur(14px)',
        borderColor: 'var(--rp-border-subtle)',
        boxShadow: 'var(--rp-shadow-card)',
        transition: 'border-color 220ms ease, box-shadow 240ms ease',
        '&:hover': {
          borderColor: 'var(--rp-border-strong)',
          boxShadow: 'var(--rp-shadow-card-hover)',
        },
      }}
    >
      {(title || action) && (
        <Stack
          sx={{
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 1,
            mb: hint ? 0.5 : 1.5,
          }}
          direction="row"
        >
          <Typography
            variant="subtitle1"
            component="h2"
            sx={{ fontWeight: 700, letterSpacing: '-0.015em', flex: 1 }}
          >
            {title}
          </Typography>
          {action}
        </Stack>
      )}
      {hint && (
        <Typography sx={{ mb: 1.75 }} variant="body2" color="text.secondary">
          {hint}
        </Typography>
      )}
      {children}
    </Paper>
  )
}

export function SymbolBox({ children }: { children: ReactNode }) {
  return (
    <Box
      sx={(theme) => {
        const isDark = theme.palette.mode === 'dark'
        const main = theme.palette.primary.main
        return {
          display: 'grid',
          placeItems: 'center',
          width: 40,
          height: 40,
          borderRadius: 2.25,
          flexShrink: 0,
          color: main,
          background: isDark
            ? `linear-gradient(135deg, ${alpha(main, 0.24)} 0%, ${alpha(main, 0.08)} 100%)`
            : `linear-gradient(135deg, ${alpha(main, 0.18)} 0%, ${alpha(main, 0.06)} 100%)`,
          border: `1px solid ${alpha(main, isDark ? 0.28 : 0.2)}`,
          boxShadow: `0 6px 14px -6px ${alpha(main, isDark ? 0.5 : 0.34)}`,
          '& svg': { fontSize: 22 },
        }
      }}
    >
      {children}
    </Box>
  )
}

export function CardGrid({ children }: { children: ReactNode }) {
  return (
    <Box
      sx={{
        display: 'grid',
        gap: 1.5,
        minWidth: 0,
        gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 270px),1fr))',
      }}
    >
      {children}
    </Box>
  )
}
