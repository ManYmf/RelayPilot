import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Switch } from '@/components/base'
import {
  campusStatusKey,
  getCampusStatus,
  setCampusEnabled,
} from '@/services/campus'
import { useQuery } from '@/services/query-client'

import { SettingItem } from './setting-comp'

export function CampusSwitch() {
  const { t } = useTranslation()
  const [saving, setSaving] = useState(false)
  const { data, error } = useQuery({
    queryKey: campusStatusKey,
    queryFn: getCampusStatus,
    refetchInterval: 3000,
    refetchOnWindowFocus: true,
  })
  const label = t('settings.campus.label')
  const status = error ? 'unavailable' : (data?.stage ?? 'loading')
  return (
    <SettingItem label={label} secondary={t(`settings.campus.${status}`)}>
      <Switch
        edge="end"
        checked={data?.enabled ?? false}
        disabled={saving || !data}
        slotProps={{ input: { 'aria-label': label } }}
        onChange={async (_, enabled) => {
          setSaving(true)
          try {
            await setCampusEnabled(enabled)
          } catch {
            // The mutation service displays the backend failure.
          } finally {
            setSaving(false)
          }
        }}
      />
    </SettingItem>
  )
}
