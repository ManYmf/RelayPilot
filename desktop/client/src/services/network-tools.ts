import { openExternalUrl } from '@/utils/open-external-url'

import { mutate } from './mutate'

export const campusPortal = 'https://vpn.nju.edu.cn'

const sites = {
  campus: campusPortal,
  guide: 'https://itsc.nju.edu.cn/21608/list.htm',
  tailscale: 'https://tailscale.com/download/windows',
  ssh: 'https://learn.microsoft.com/windows-server/administration/openssh/openssh_install_firstuse',
  code: 'https://code.visualstudio.com/Download',
  extension:
    'https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-ssh',
}

export function openNetworkSite(site: keyof typeof sites) {
  void mutate(() => openExternalUrl(sites[site]), {
    id: 'network-tools-browser',
  }).catch(() => {})
}
