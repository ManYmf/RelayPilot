import { ExtensionOutlined } from '@mui/icons-material'
import { Button } from '@mui/material'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'

import { navigationItems } from '@/pages/_navigation-meta'

export function ComponentManagerLink({
  disabled = false,
}: {
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { path, label } = navigationItems.components
  return (
    <Button
      size="small"
      startIcon={<ExtensionOutlined />}
      disabled={disabled}
      onClick={() => navigate(path)}
    >
      {t(label)}
    </Button>
  )
}
