import { alpha, styled } from '@mui/material/styles'
import { default as MuiSwitch, SwitchProps } from '@mui/material/Switch'

export const Switch = styled((props: SwitchProps) => (
  <MuiSwitch
    focusVisibleClassName=".Mui-focusVisible"
    disableRipple
    {...props}
  />
))(({ theme }) => {
  const isDark = theme.palette.mode === 'dark'
  const primary = theme.palette.primary.main
  const primaryLight = theme.palette.primary.light
  const primaryDark = theme.palette.primary.dark

  return {
    width: 44,
    height: 26,
    padding: 0,
    marginRight: 1,
    overflow: 'visible',
    '& .MuiSwitch-switchBase': {
      padding: 0,
      margin: 2.5,
      transitionDuration: '260ms',
      transitionTimingFunction: 'cubic-bezier(0.22, 1, 0.36, 1)',
      '&.Mui-checked': {
        transform: 'translateX(18px)',
        color: '#ffffff',
        '& .MuiSwitch-thumb': {
          backgroundColor: isDark ? '#061a17' : '#ffffff',
          boxShadow: isDark
            ? `0 2px 8px rgba(0, 0, 0, 0.45), 0 0 0 1px ${alpha(primaryLight, 0.35)}`
            : '0 2px 6px rgba(6, 36, 30, 0.28)',
        },
        '& + .MuiSwitch-track': {
          background: isDark
            ? `linear-gradient(135deg, ${primaryLight} 0%, ${primary} 100%)`
            : `linear-gradient(135deg, ${primary} 0%, ${primaryDark} 100%)`,
          opacity: 1,
          border: '1px solid transparent',
          boxShadow: `0 0 14px -2px ${alpha(primary, isDark ? 0.55 : 0.42)}, inset 0 1px 0 rgba(255, 255, 255, 0.25)`,
        },
        '&.Mui-disabled + .MuiSwitch-track': {
          opacity: 0.45,
          boxShadow: 'none',
        },
      },
      '&.Mui-focusVisible .MuiSwitch-thumb': {
        color: primary,
        border: '5px solid #fff',
      },
      '&.Mui-disabled .MuiSwitch-thumb': {
        color: isDark ? theme.palette.grey[600] : theme.palette.grey[100],
      },
      '&.Mui-disabled + .MuiSwitch-track': {
        opacity: isDark ? 0.3 : 0.65,
      },
    },
    '& .MuiSwitch-thumb': {
      boxSizing: 'border-box',
      width: 21,
      height: 21,
      backgroundColor: '#ffffff',
      boxShadow: isDark
        ? '0 2px 6px rgba(0, 0, 0, 0.48)'
        : '0 2px 5px rgba(9, 44, 36, 0.22)',
      transition:
        'transform 220ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 220ms ease',
    },
    '& .MuiSwitch-track': {
      borderRadius: 999,
      backgroundColor: isDark
        ? 'rgba(130, 224, 198, 0.16)'
        : 'rgba(13, 88, 72, 0.18)',
      border: `1px solid ${
        isDark ? 'rgba(130, 224, 198, 0.14)' : 'rgba(13, 88, 72, 0.12)'
      }`,
      opacity: 1,
      transition:
        'background 260ms ease, background-color 260ms ease, box-shadow 260ms ease, border-color 260ms ease',
    },
  }
})
