import {
  getCampusStatus as queryCampus,
  setCampusEnabled as enableCampus,
} from './cmds'

import { mutate } from './mutate'
import { setCacheData } from './query-client'

export const campusStatusKey = 'relaypilot-campus-status'

export const getCampusStatus = queryCampus

export function setCampusEnabled(enabled: boolean) {
  return mutate(() => enableCampus(enabled), {
    id: campusStatusKey,
    onFulfilled: (status) => void setCacheData(campusStatusKey, status),
  })
}
