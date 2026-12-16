import { alpha, createTheme, Theme as MuiTheme, Shadows } from '@mui/material'
import {
  getCurrentWebviewWindow,
  WebviewWindow,
} from '@tauri-apps/api/webviewWindow'
import { Theme as TauriOsTheme } from '@tauri-apps/api/window'
import { useEffect, useMemo } from 'react'

import { useVerge } from '@/hooks/use-verge'
import { defaultDarkTheme, defaultTheme } from '@/pages/_theme'
import { useSetThemeMode, useThemeMode } from '@/services/states'

const CSS_INJECTION_SCOPE_ROOT = '[data-css-injection-root]'
const CSS_INJECTION_SCOPE_LIMIT =
  ':is(.monaco-editor .view-lines, .monaco-editor .view-line, .monaco-editor .margin, .monaco-editor .margin-view-overlays, .monaco-editor .view-overlays, .monaco-editor [class^="mtk"], .monaco-editor [class*=" mtk"])'
const TOP_LEVEL_AT_RULES = [
  '@charset',
  '@import',
  '@namespace',
  '@font-face',
  '@keyframes',
  '@counter-style',
  '@page',
  '@property',
  '@font-feature-values',
  '@color-profile',
]
let cssScopeSupport: boolean | null = null

const canUseCssScope = () => {
  if (cssScopeSupport !== null) {
    return cssScopeSupport
  }
  try {
    const testStyle = document.createElement('style')
    testStyle.textContent = '@scope (:root) { }'
    document.head.appendChild(testStyle)
    cssScopeSupport = !!testStyle.sheet?.cssRules?.length
    document.head.removeChild(testStyle)
  } catch {
    cssScopeSupport = false
  }
  return cssScopeSupport
}

const wrapCssInjectionWithScope = (css?: string) => {
  if (!css?.trim()) {
    return ''
  }
  const lowerCss = css.toLowerCase()
  const hasTopLevelOnlyRule = TOP_LEVEL_AT_RULES.some((rule) =>
    lowerCss.includes(rule),
  )
  if (hasTopLevelOnlyRule) {
    return null
  }
  const scopeRoot = CSS_INJECTION_SCOPE_ROOT
  const scopeLimit = `${CSS_INJECTION_SCOPE_LIMIT} > *`
  const scopedBlock = `@scope (${scopeRoot}) to (${scopeLimit}) {
${css}
}`
  return scopedBlock
}

const buildShadows = (isDark: boolean): Shadows => {
  const key = isDark ? 'rgba(0, 0, 0, 0.45)' : 'rgba(10, 42, 35, 0.08)'
  const ambient = isDark ? 'rgba(0, 0, 0, 0.28)' : 'rgba(10, 42, 35, 0.04)'
  const scale = [
    'none',
    `0 1px 3px ${ambient}, 0 1px 2px ${key}`,
    `0 3px 8px -2px ${key}, 0 1px 3px ${ambient}`,
    `0 6px 16px -4px ${key}, 0 2px 6px ${ambient}`,
    `0 10px 24px -6px ${key}, 0 3px 8px ${ambient}`,
    `0 14px 32px -8px ${key}, 0 4px 12px ${ambient}`,
    `0 18px 40px -10px ${key}, 0 6px 16px ${ambient}`,
    `0 22px 48px -12px ${key}, 0 8px 20px ${ambient}`,
    `0 26px 56px -12px ${key}, 0 10px 24px ${ambient}`,
  ]
  return Array.from(
    { length: 25 },
    (_, i) => scale[Math.min(i, scale.length - 1)],
  ) as Shadows
}

/**
 * custom theme
 */
export const useCustomTheme = () => {
  const appWindow: WebviewWindow = useMemo(() => getCurrentWebviewWindow(), [])
  const { verge } = useVerge()
  const { theme_mode, theme_setting } = verge ?? {}
  const mode = useThemeMode()
  const setMode = useSetThemeMode()
  const userBackgroundImage = theme_setting?.background_image || ''
  const hasUserBackground = !!userBackgroundImage

  useEffect(() => {
    if (theme_mode === 'light' || theme_mode === 'dark') {
      setMode(theme_mode)
    }
  }, [theme_mode, setMode])

  useEffect(() => {
    if (theme_mode !== 'system') {
      return
    }

    let isMounted = true

    const timerId = setTimeout(() => {
      if (!isMounted) return
      appWindow
        .theme()
        .then((systemTheme) => {
          if (isMounted && systemTheme) {
            setMode(systemTheme)
          }
        })
        .catch((err) => {
          console.error('Failed to get initial system theme:', err)
        })
    }, 0)

    const unlistenPromise = appWindow.onThemeChanged(({ payload }) => {
      if (isMounted) {
        setMode(payload)
      }
    })

    return () => {
      isMounted = false
      clearTimeout(timerId)
      unlistenPromise
        .then((unlistenFn) => {
          if (typeof unlistenFn === 'function') {
            unlistenFn()
          }
        })
        .catch((err) => {
          console.error('Failed to unlisten from theme changes:', err)
        })
    }
  }, [theme_mode, appWindow, setMode])

  useEffect(() => {
    if (theme_mode === undefined) {
      return
    }

    if (theme_mode === 'system') {
      appWindow.setTheme(null).catch((err) => {
        console.error(
          'Failed to set window theme to follow system (setTheme(null)):',
          err,
        )
      })
    } else if (mode) {
      appWindow.setTheme(mode as TauriOsTheme).catch((err) => {
        console.error(`Failed to set window theme to ${mode}:`, err)
      })
    }
  }, [mode, appWindow, theme_mode])

  const theme = useMemo(() => {
    const setting = theme_setting || {}
    const isDark = mode === 'dark'
    const dt = isDark ? defaultDarkTheme : defaultTheme
    const paperSurface = isDark ? '#122422' : '#ffffff'

    const createAppTheme = (useCustomPalette: boolean): MuiTheme => {
      const primaryMain =
        (useCustomPalette && setting.primary_color) || dt.primary_color
      const secondaryMain =
        (useCustomPalette && setting.secondary_color) || dt.secondary_color
      const fontFamily =
        useCustomPalette && setting.font_family
          ? `${setting.font_family}, ${dt.font_family}`
          : dt.font_family

      const base = createTheme({
        breakpoints: {
          values: { xs: 0, sm: 650, md: 900, lg: 1200, xl: 1536 },
        },
        shape: { borderRadius: 12 },
        palette: {
          mode,
          primary: { main: primaryMain },
          secondary: { main: secondaryMain },
          info: {
            main: (useCustomPalette && setting.info_color) || dt.info_color,
          },
          error: {
            main: (useCustomPalette && setting.error_color) || dt.error_color,
          },
          warning: {
            main:
              (useCustomPalette && setting.warning_color) || dt.warning_color,
          },
          success: {
            main:
              (useCustomPalette && setting.success_color) || dt.success_color,
          },
          text: {
            primary:
              (useCustomPalette && setting.primary_text) || dt.primary_text,
            secondary:
              (useCustomPalette && setting.secondary_text) || dt.secondary_text,
          },
          divider: isDark
            ? 'rgba(130, 224, 198, 0.13)'
            : 'rgba(13, 100, 82, 0.10)',
          background: {
            paper: paperSurface,
            default: dt.background_color,
          },
        },
        shadows: buildShadows(isDark),
        typography: {
          fontFamily,
          button: {
            textTransform: 'none',
            fontWeight: 600,
          },
        },
      })

      const pMain = base.palette.primary.main
      const pDark = base.palette.primary.dark
      const pLight = base.palette.primary.light
      const glassBorder = isDark ? alpha(pMain, 0.18) : alpha(pMain, 0.14)
      const elevatedBg = isDark
        ? 'rgba(14, 30, 28, 0.90)'
        : 'rgba(255, 255, 255, 0.92)'
      const topSpecular = isDark
        ? 'inset 0 1px 0 rgba(255, 255, 255, 0.08)'
        : 'inset 0 1px 0 rgba(255, 255, 255, 0.95)'

      return createTheme(base, {
        components: {
          MuiButton: {
            styleOverrides: {
              root: {
                borderRadius: 10,
                fontWeight: 600,
                letterSpacing: '-0.01em',
                transition:
                  'transform 180ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 200ms ease, background 200ms ease, border-color 200ms ease',
                '&:active:not(:disabled)': {
                  transform: 'scale(0.98)',
                },
              },
              containedPrimary: {
                background: isDark
                  ? `linear-gradient(135deg, ${pLight} 0%, ${pMain} 100%)`
                  : `linear-gradient(135deg, ${pMain} 0%, ${pDark} 100%)`,
                boxShadow: `0 6px 18px -6px ${alpha(pMain, isDark ? 0.55 : 0.48)}, inset 0 1px 0 rgba(255, 255, 255, ${isDark ? 0.35 : 0.22})`,
                '&:hover': {
                  background: isDark
                    ? `linear-gradient(135deg, ${pLight} 0%, ${pMain} 85%)`
                    : `linear-gradient(135deg, ${pLight} 0%, ${pMain} 100%)`,
                  boxShadow: `0 10px 24px -6px ${alpha(pMain, isDark ? 0.65 : 0.56)}, inset 0 1px 0 rgba(255, 255, 255, 0.32)`,
                  transform: 'translateY(-1px)',
                },
              },
              outlined: {
                borderColor: glassBorder,
                backdropFilter: 'blur(8px)',
                backgroundColor: isDark
                  ? 'rgba(255, 255, 255, 0.025)'
                  : 'rgba(255, 255, 255, 0.55)',
                '&:hover': {
                  borderColor: alpha(pMain, 0.45),
                  backgroundColor: alpha(pMain, isDark ? 0.12 : 0.07),
                },
              },
            },
          },
          MuiIconButton: {
            styleOverrides: {
              root: {
                borderRadius: 10,
                transition:
                  'transform 180ms cubic-bezier(0.22, 1, 0.36, 1), background-color 180ms ease, color 180ms ease',
                '&:hover': {
                  backgroundColor: alpha(pMain, isDark ? 0.14 : 0.09),
                },
                '&:active:not(:disabled)': {
                  transform: 'scale(0.94)',
                },
              },
            },
          },
          MuiChip: {
            styleOverrides: {
              root: {
                borderRadius: 999,
                fontWeight: 550,
                transition: 'all 180ms ease',
              },
              outlined: {
                borderColor: glassBorder,
                backgroundColor: isDark
                  ? 'rgba(255, 255, 255, 0.03)'
                  : 'rgba(255, 255, 255, 0.65)',
              },
              filled: {
                backgroundColor: isDark
                  ? alpha(pMain, 0.13)
                  : alpha(pMain, 0.08),
              },
            },
          },
          MuiDialog: {
            styleOverrides: {
              paper: {
                borderRadius: 18,
                backgroundColor: elevatedBg,
                backdropFilter: 'blur(24px) saturate(165%)',
                border: `1px solid ${glassBorder}`,
                boxShadow: `${isDark ? '0 28px 68px -12px rgba(0, 0, 0, 0.72)' : '0 24px 60px -12px rgba(8, 42, 35, 0.22)'}, ${topSpecular}`,
                backgroundImage: 'none',
              },
            },
          },
          MuiBackdrop: {
            styleOverrides: {
              root: {
                backgroundColor: isDark
                  ? 'rgba(3, 10, 9, 0.62)'
                  : 'rgba(11, 34, 29, 0.28)',
                backdropFilter: 'blur(6px)',
              },
              invisible: {
                backgroundColor: 'transparent',
                backdropFilter: 'none',
              },
            },
          },
          MuiMenu: {
            styleOverrides: {
              paper: {
                borderRadius: 14,
                backgroundColor: elevatedBg,
                backdropFilter: 'blur(20px) saturate(160%)',
                border: `1px solid ${glassBorder}`,
                boxShadow: `${isDark ? '0 18px 42px -10px rgba(0, 0, 0, 0.65)' : '0 14px 36px -10px rgba(8, 42, 35, 0.18)'}, ${topSpecular}`,
                backgroundImage: 'none',
              },
            },
          },
          MuiMenuItem: {
            styleOverrides: {
              root: {
                borderRadius: 8,
                margin: '2px 6px',
                transition: 'background-color 150ms ease, color 150ms ease',
                '&:hover': {
                  backgroundColor: alpha(pMain, isDark ? 0.14 : 0.08),
                },
                '&.Mui-selected': {
                  backgroundColor: alpha(pMain, isDark ? 0.22 : 0.13),
                  fontWeight: 600,
                },
              },
            },
          },
          MuiPopover: {
            styleOverrides: {
              paper: {
                borderRadius: 14,
                backgroundColor: elevatedBg,
                backdropFilter: 'blur(20px) saturate(160%)',
                border: `1px solid ${glassBorder}`,
                backgroundImage: 'none',
              },
            },
          },
          MuiTooltip: {
            styleOverrides: {
              tooltip: {
                borderRadius: 9,
                padding: '6px 11px',
                fontSize: 12,
                fontWeight: 500,
                backgroundColor: isDark
                  ? 'rgba(10, 26, 24, 0.94)'
                  : 'rgba(15, 42, 36, 0.92)',
                color: '#f0faf7',
                border: `1px solid ${alpha(pMain, 0.26)}`,
                backdropFilter: 'blur(12px)',
                boxShadow: '0 10px 24px -6px rgba(0, 0, 0, 0.32)',
              },
              arrow: {
                color: isDark
                  ? 'rgba(10, 26, 24, 0.94)'
                  : 'rgba(15, 42, 36, 0.92)',
              },
            },
          },
          MuiOutlinedInput: {
            styleOverrides: {
              root: {
                borderRadius: 10,
                backgroundColor: isDark
                  ? 'rgba(255, 255, 255, 0.03)'
                  : 'rgba(255, 255, 255, 0.72)',
                transition:
                  'border-color 180ms ease, box-shadow 180ms ease, background-color 180ms ease',
                '& .MuiOutlinedInput-notchedOutline': {
                  borderColor: glassBorder,
                },
                '&:hover .MuiOutlinedInput-notchedOutline': {
                  borderColor: alpha(pMain, 0.42),
                },
                '&.Mui-focused': {
                  boxShadow: `0 0 0 3px ${alpha(pMain, isDark ? 0.22 : 0.16)}`,
                },
              },
            },
          },
          MuiTabs: {
            styleOverrides: {
              indicator: {
                height: 3,
                borderRadius: 999,
                background: `linear-gradient(90deg, ${pMain}, ${base.palette.secondary.main})`,
                boxShadow: `0 0 10px ${alpha(pMain, 0.55)}`,
              },
            },
          },
          MuiTab: {
            styleOverrides: {
              root: {
                textTransform: 'none',
                fontWeight: 600,
                borderRadius: '10px 10px 0 0',
                transition: 'color 180ms ease, background-color 180ms ease',
                '&:hover': {
                  backgroundColor: alpha(pMain, isDark ? 0.08 : 0.05),
                },
              },
            },
          },
          MuiToggleButtonGroup: {
            styleOverrides: {
              root: {
                padding: 3,
                borderRadius: 11,
                backgroundColor: isDark
                  ? 'rgba(255, 255, 255, 0.04)'
                  : 'rgba(13, 124, 102, 0.06)',
                border: `1px solid ${glassBorder}`,
                gap: 2,
              },
              grouped: {
                border: 0,
                borderRadius: '8px !important',
                margin: 0,
              },
            },
          },
          MuiToggleButton: {
            styleOverrides: {
              root: {
                borderRadius: 8,
                fontWeight: 600,
                color: base.palette.text.secondary,
                transition: 'all 180ms ease',
                '&.Mui-selected': {
                  color: isDark ? '#08201b' : '#ffffff',
                  background: isDark
                    ? `linear-gradient(135deg, ${pLight}, ${pMain})`
                    : `linear-gradient(135deg, ${pMain}, ${pDark})`,
                  boxShadow: `0 4px 12px -4px ${alpha(pMain, 0.55)}`,
                  '&:hover': {
                    background: isDark
                      ? `linear-gradient(135deg, ${pLight}, ${pMain})`
                      : `linear-gradient(135deg, ${pMain}, ${pDark})`,
                  },
                },
              },
            },
          },
          MuiAlert: {
            styleOverrides: {
              root: {
                borderRadius: 12,
                backdropFilter: 'blur(10px)',
                border: `1px solid ${glassBorder}`,
              },
            },
          },
          MuiLinearProgress: {
            styleOverrides: {
              root: {
                borderRadius: 999,
                height: 5,
                backgroundColor: alpha(pMain, isDark ? 0.16 : 0.12),
              },
              bar: {
                borderRadius: 999,
                background: `linear-gradient(90deg, ${pMain}, ${base.palette.secondary.main})`,
              },
            },
          },
        },
      })
    }

    let muiTheme: MuiTheme
    try {
      muiTheme = createAppTheme(true)
    } catch (e) {
      console.error('Error creating MUI theme, falling back to defaults:', e)
      muiTheme = createAppTheme(false)
    }

    const rootEle = document.documentElement
    if (rootEle) {
      const pMain = muiTheme.palette.primary.main
      const sMain = muiTheme.palette.secondary.main
      const backgroundColor = dt.background_color
      const selectColor = isDark ? '#09221d' : '#ffffff'
      const scrollColor = isDark
        ? 'rgba(130, 224, 198, 0.22)'
        : 'rgba(13, 100, 82, 0.22)'
      const dividerColor = isDark
        ? 'rgba(130, 224, 198, 0.13)'
        : 'rgba(13, 100, 82, 0.10)'

      const canvasBg = hasUserBackground
        ? 'transparent'
        : isDark
          ? `radial-gradient(64% 52% at 92% 4%, ${alpha(pMain, 0.16)} 0%, transparent 62%), radial-gradient(56% 48% at 6% 96%, ${alpha(sMain, 0.11)} 0%, transparent 60%), radial-gradient(45% 42% at 14% 12%, rgba(45, 212, 191, 0.08) 0%, transparent 58%), linear-gradient(160deg, #071211 0%, #0b1817 52%, #091518 100%)`
          : `radial-gradient(62% 52% at 92% 4%, ${alpha(pMain, 0.13)} 0%, transparent 62%), radial-gradient(54% 46% at 8% 96%, ${alpha(sMain, 0.09)} 0%, transparent 60%), radial-gradient(48% 42% at 16% 10%, rgba(255, 255, 255, 0.85) 0%, transparent 64%), linear-gradient(160deg, #f3faf7 0%, #eaf3ef 54%, #edf4f6 100%)`

      rootEle.style.setProperty('--divider-color', dividerColor)
      rootEle.style.setProperty('--background-color', backgroundColor)
      rootEle.style.setProperty('--selection-color', selectColor)
      rootEle.style.setProperty('--scroller-color', scrollColor)
      rootEle.style.setProperty('--primary-main', pMain)
      rootEle.style.setProperty('--secondary-main', sMain)
      rootEle.style.setProperty('--background-color-alpha', alpha(pMain, 0.12))
      rootEle.style.setProperty(
        '--window-border-color',
        isDark ? 'rgba(130, 224, 198, 0.16)' : 'rgba(13, 100, 82, 0.13)',
      )
      rootEle.style.setProperty('--scrollbar-bg', 'transparent')
      rootEle.style.setProperty(
        '--scrollbar-thumb',
        isDark ? 'rgba(130, 224, 198, 0.22)' : 'rgba(13, 100, 82, 0.22)',
      )
      rootEle.style.setProperty('--rp-canvas-bg', canvasBg)
      rootEle.style.setProperty(
        '--rp-sidebar-bg',
        isDark ? 'rgba(10, 22, 20, 0.76)' : 'rgba(255, 255, 255, 0.68)',
      )
      rootEle.style.setProperty(
        '--rp-header-bg',
        isDark ? 'rgba(10, 22, 20, 0.66)' : 'rgba(248, 253, 251, 0.72)',
      )
      rootEle.style.setProperty(
        '--rp-surface-card',
        isDark ? 'rgba(16, 33, 30, 0.78)' : 'rgba(255, 255, 255, 0.86)',
      )
      rootEle.style.setProperty(
        '--rp-surface-card-solid',
        isDark ? '#132724' : '#ffffff',
      )
      rootEle.style.setProperty(
        '--rp-surface-card-hover',
        isDark ? 'rgba(22, 45, 41, 0.90)' : 'rgba(255, 255, 255, 0.96)',
      )
      rootEle.style.setProperty(
        '--rp-border-subtle',
        isDark ? 'rgba(130, 224, 198, 0.13)' : 'rgba(13, 100, 82, 0.10)',
      )
      rootEle.style.setProperty(
        '--rp-border-strong',
        isDark ? alpha(pMain, 0.36) : alpha(pMain, 0.28),
      )
      rootEle.style.setProperty(
        '--rp-specular-top',
        isDark
          ? 'inset 0 1px 0 rgba(255, 255, 255, 0.07)'
          : 'inset 0 1px 0 rgba(255, 255, 255, 0.95)',
      )
      rootEle.style.setProperty(
        '--rp-shadow-card',
        isDark
          ? `0 10px 28px -12px rgba(0, 0, 0, 0.56), inset 0 1px 0 rgba(255, 255, 255, 0.06)`
          : `0 10px 26px -14px rgba(9, 44, 36, 0.16), 0 2px 6px -2px rgba(9, 44, 36, 0.06), inset 0 1px 0 rgba(255, 255, 255, 0.92)`,
      )
      rootEle.style.setProperty(
        '--rp-shadow-card-hover',
        isDark
          ? `0 16px 36px -12px rgba(0, 0, 0, 0.68), 0 0 0 1px ${alpha(pMain, 0.24)}, inset 0 1px 0 rgba(255, 255, 255, 0.1)`
          : `0 16px 34px -14px ${alpha(pMain, 0.24)}, 0 4px 10px -2px rgba(9, 44, 36, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.98)`,
      )
      rootEle.style.setProperty(
        '--rp-primary-glow',
        alpha(pMain, isDark ? 0.38 : 0.28),
      )
      rootEle.style.setProperty(
        '--rp-secondary-glow',
        alpha(sMain, isDark ? 0.34 : 0.24),
      )
      rootEle.style.setProperty(
        '--user-background-image',
        hasUserBackground ? `url('${userBackgroundImage}')` : 'none',
      )
      rootEle.style.setProperty(
        '--background-blend-mode',
        setting.background_blend_mode || 'normal',
      )
      rootEle.style.setProperty(
        '--background-opacity',
        setting.background_opacity !== undefined
          ? String(setting.background_opacity)
          : '1',
      )
      rootEle.setAttribute('data-css-injection-root', 'true')
      rootEle.setAttribute('data-theme-mode', mode)
    }

    let styleElement = document.querySelector('style#verge-theme')
    if (!styleElement) {
      styleElement = document.createElement('style')
      styleElement.id = 'verge-theme'
      document.head.appendChild(styleElement!)
    }

    if (styleElement) {
      let scopedCss: string | null = null
      if (canUseCssScope() && setting.css_injection) {
        scopedCss = wrapCssInjectionWithScope(setting.css_injection)
      }
      const effectiveInjectedCss = scopedCss ?? setting.css_injection ?? ''
      const globalStyles = `
        ::-webkit-scrollbar {
          width: 6px;
          height: 6px;
          background-color: transparent;
        }
        ::-webkit-scrollbar-thumb {
          background-color: var(--scrollbar-thumb);
          border-radius: 999px;
        }
        ::-webkit-scrollbar-thumb:hover {
          background-color: ${
            isDark ? 'rgba(94, 234, 212, 0.42)' : 'rgba(13, 124, 102, 0.42)'
          };
        }

        body {
          font-family: ${dt.font_family};
          background-color: var(--background-color);
          ${
            hasUserBackground
              ? `
            background-image: var(--user-background-image);
            background-size: cover;
            background-position: center;
            background-attachment: fixed;
            background-blend-mode: var(--background-blend-mode);
            opacity: var(--background-opacity);
          `
              : ''
          }
        }
      `

      styleElement.innerHTML = effectiveInjectedCss + globalStyles
    }

    return muiTheme
  }, [mode, theme_setting, userBackgroundImage, hasUserBackground])

  useEffect(() => {
    const id = setTimeout(() => {
      const dom = document.querySelector('#Gradient2')
      if (dom) {
        dom.innerHTML = `
        <stop offset="0%" stop-color="${theme.palette.primary.main}" />
        <stop offset="80%" stop-color="${theme.palette.primary.dark}" />
        <stop offset="100%" stop-color="${theme.palette.primary.dark}" />
        `
      }
    }, 0)
    return () => clearTimeout(id)
  }, [theme.palette.primary.main, theme.palette.primary.dark])

  return { theme }
}
