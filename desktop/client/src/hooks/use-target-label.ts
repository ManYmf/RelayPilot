import { useTranslation } from 'react-i18next'

export function useTargetLabel(smart: string | null | undefined) {
  const { t } = useTranslation()
  return (target: string) =>
    target === 'DIRECT'
      ? t('center.routing.direct')
      : target === 'REJECT'
        ? t('center.routing.reject')
        : t(
            target === smart ? 'center.routing.smart' : 'center.routing.group',
          ) +
          ' · ' +
          target
}
