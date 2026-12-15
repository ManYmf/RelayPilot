import { expireDiagnosis } from '@/store/diagnostics'

import type { VisualRoute } from './bindings'
import { previewVisualRoutes, saveVisualRoutes } from './cmds'
import { mutate } from './mutate'
import { revalidateQueries } from './query-client'

export const testRoutes = previewVisualRoutes

export async function saveRoutes(
  profile: string,
  expected: VisualRoute[],
  rules: VisualRoute[],
) {
  const result = await mutate(
    () => saveVisualRoutes(profile, expected, rules),
    {
      id: 'patch-verge-config',
      task: 'rules',
      errorNotice: false,
    },
  )
  if (result.ok) {
    expireDiagnosis()
    await revalidateQueries([
      ['getVergeConfig'],
      ['getRules'],
      ['getRuntimeConfig'],
    ]).catch(() => {})
  }
  return result.ok
}
