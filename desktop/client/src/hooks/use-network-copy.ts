import { useTranslation } from 'react-i18next'

const chinese = (zh: string, _en: string) => zh
const english = (_zh: string, en: string) => en

export function useNetworkCopy() {
  const { i18n } = useTranslation()
  return i18n.language.toLowerCase().startsWith('zh') ? chinese : english
}
