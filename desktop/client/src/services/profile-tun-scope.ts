import { expireDiagnosis } from '@/store/diagnostics'

import type { ProfileTunScope } from './bindings'
import { saveProfileTunScope } from './cmds'
import { mutate } from './mutate'
import { revalidateQueries } from './query-client'

export async function applyTunScope(
  profile: string,
  expected: ProfileTunScope,
  scope: ProfileTunScope,
) {
  try {
    await mutate(() => saveProfileTunScope(profile, expected, scope), {
      id: 'patch-verge-config',
      task: 'rules',
      errorNotice: false,
    })
  } finally {
    expireDiagnosis()
    await revalidateQueries([
      ['getVergeConfig'],
      ['getRuntimeConfig'],
      ['getRules'],
    ]).catch(() => {})
  }
}
