import { getRelaySiteUsage } from './cmds'

export type UsagePeriod = 'month' | 'lifetime'

export function getSiteUsage(period: UsagePeriod, offset: number) {
  return getRelaySiteUsage(period, offset)
}
