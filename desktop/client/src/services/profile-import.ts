import { importProfile } from './cmds'
import { mutate } from './mutate'
import { errorDetail, showNotice } from './notice-service'

// Keep the existing fallback inside the same resource lock and history entry.
export const importSubscription = (url: string) =>
  mutate(
    async () => {
      try {
        await importProfile(url)
        return 'default'
      } catch (error) {
        if (errorDetail(error).toLowerCase().includes('legacy tls')) throw error
        showNotice.info('profiles.page.feedback.notifications.importRetry')
        await importProfile(url, { with_proxy: false, self_proxy: true })
        return 'proxy'
      }
    },
    { id: 'import-profile', task: 'profileImport', errorNotice: false },
  )
