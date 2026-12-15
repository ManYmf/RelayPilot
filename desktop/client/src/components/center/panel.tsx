import { Box, Paper, Stack, Typography } from '@mui/material'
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
        borderRadius: 2.5,
        overflowWrap: 'anywhere',
        bgcolor: (theme) =>
          theme.palette.mode === 'dark' ? '#20312e' : '#fff',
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
            sx={{ fontWeight: 700, flex: 1 }}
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
      sx={{
        display: 'grid',
        placeItems: 'center',
        width: 38,
        height: 38,
        borderRadius: 2,
        flexShrink: 0,
        color: 'primary.main',
        bgcolor: 'action.selected',
        '& svg': { fontSize: 22 },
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
