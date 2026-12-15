import { Button } from '@mui/material'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { navigationItems } from '@/pages/_navigation-meta'

export function TaskCenterButton() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  return (
    <Button onClick={() => navigate(navigationItems.tasks.path)}>
      {t('connections.tasks.view')}
    </Button>
  )
}
