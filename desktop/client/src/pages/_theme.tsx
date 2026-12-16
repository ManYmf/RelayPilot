import getSystem from '@/utils/get-system'
const OS = getSystem()

// default theme setting — Porcelain Jade & Glacier Aqua
export const defaultTheme = {
  primary_color: '#0d7c66',
  secondary_color: '#2b6cb0',
  primary_text: '#0f2420',
  secondary_text: '#4d6861',
  info_color: '#0d7c66',
  error_color: '#e53935',
  warning_color: '#e68a00',
  success_color: '#0ea55b',
  background_color: '#eef5f2',
  font_family: `-apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Microsoft YaHei UI", "Microsoft YaHei", Roboto, "Helvetica Neue", Arial, sans-serif, "Apple Color Emoji"${
    OS === 'windows' ? ', twemoji mozilla' : ''
  }`,
}

// dark mode — Obsidian Aurora & Luminous Champagne
export const defaultDarkTheme = {
  ...defaultTheme,
  primary_color: '#5eead4',
  secondary_color: '#f0b97a',
  primary_text: '#f0faf7',
  background_color: '#0b1615',
  secondary_text: '#92b4ac',
  info_color: '#5eead4',
  error_color: '#ff5a5f',
  warning_color: '#f5b864',
  success_color: '#34d399',
}
