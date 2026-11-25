import getSystem from '@/utils/get-system'
const OS = getSystem()

// default theme setting
export const defaultTheme = {
  primary_color: '#116957',
  secondary_color: '#326599',
  primary_text: '#172e2a',
  secondary_text: '#556962',
  info_color: '#116957',
  error_color: '#FF3B30',
  warning_color: '#FF9500',
  success_color: '#06943D',
  background_color: '#f0f4f2',
  font_family: `-apple-system, BlinkMacSystemFont,"Microsoft YaHei UI", "Microsoft YaHei", Roboto, "Helvetica Neue", Arial, sans-serif, "Apple Color Emoji"${
    OS === 'windows' ? ', twemoji mozilla' : ''
  }`,
}

// dark mode
export const defaultDarkTheme = {
  ...defaultTheme,
  primary_color: '#67d6b3',
  secondary_color: '#e8ae74',
  primary_text: '#FFFFFF',
  background_color: '#142422',
  secondary_text: '#b7c8c3',
  info_color: '#67d6b3',
  error_color: '#FF453A',
  warning_color: '#e8ae74',
  success_color: '#30D158',
}
