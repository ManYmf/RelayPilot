import { alpha, Box, styled } from '@mui/material'

export const ProfileBox = styled(Box)(
  ({ theme, 'aria-selected': selected }) => {
    const { mode, primary, text } = theme.palette
    const isDark = mode === 'dark'
    const isSelected = Boolean(selected)

    const color = isDark ? alpha(text.secondary, 0.8) : text.secondary
    const h2color = isSelected ? primary.main : text.primary

    return {
      position: 'relative',
      display: 'block',
      cursor: 'pointer',
      textAlign: 'left',
      padding: '10px 16px',
      width: '100%',
      boxSizing: 'border-box',
      background: isSelected
        ? `linear-gradient(135deg, ${alpha(primary.main, isDark ? 0.2 : 0.12)} 0%, ${alpha(primary.main, isDark ? 0.06 : 0.025)} 100%), var(--rp-surface-card)`
        : 'var(--rp-surface-card)',
      backdropFilter: 'blur(14px)',
      border: `1px solid ${
        isSelected
          ? alpha(primary.main, isDark ? 0.42 : 0.34)
          : 'var(--rp-border-subtle)'
      }`,
      borderRadius: '14px',
      boxShadow: isSelected
        ? `0 12px 26px -14px ${alpha(primary.main, isDark ? 0.58 : 0.38)}, var(--rp-specular-top)`
        : 'var(--rp-shadow-card)',
      color,
      overflow: 'hidden',
      transition:
        'transform 200ms cubic-bezier(0.22, 1, 0.36, 1), border-color 200ms ease, box-shadow 220ms ease, background 200ms ease',
      '&::before': isSelected
        ? {
            content: '""',
            position: 'absolute',
            left: 0,
            top: 10,
            bottom: 10,
            width: 3.5,
            borderRadius: '0 999px 999px 0',
            background: `linear-gradient(180deg, ${primary.light}, ${primary.main})`,
            boxShadow: `0 0 12px ${alpha(primary.main, 0.72)}`,
          }
        : undefined,
      '&:hover': {
        transform: 'translateY(-1px)',
        borderColor: isSelected
          ? alpha(primary.main, isDark ? 0.56 : 0.46)
          : 'var(--rp-border-strong)',
        boxShadow: 'var(--rp-shadow-card-hover)',
      },
      '& h2': { color: h2color },
    }
  },
)
