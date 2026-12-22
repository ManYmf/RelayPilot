import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'

import {
  campusCommand,
  previewMeshIdentity,
  previewNetwork,
  previewWorkspaces,
} from './campus'
import { lineCommand, setStrategy } from './lines'
import { routeCommand, sampleConnections, visualRules } from './routes'

const themeKey = 'relaypilot.preview.theme'
const dark = localStorage.getItem(themeKey) === 'dark'
const theme = document.getElementById('preview-theme')!
theme.textContent = dark ? '切换到浅色' : '切换到深色'
theme.onclick = () => {
  localStorage.setItem(themeKey, dark ? 'light' : 'dark')
  location.reload()
}
document.getElementById('preview-reset')!.onclick = () => {
  localStorage.clear()
  sessionStorage.clear()
  location.replace('/')
}
localStorage.setItem(
  'relaypilot.workspaces',
  JSON.stringify({ version: 1, data: previewWorkspaces }),
)

let timer = 0
function explain(message: string) {
  const toast = document.getElementById('preview-toast')!
  toast.textContent = message
  toast.hidden = false
  window.clearTimeout(timer)
  timer = window.setTimeout(() => {
    toast.hidden = true
  }, 3300)
}

type Args = Record<string, any>
const state: Args = {
  language: 'zh',
  theme_mode: dark ? 'dark' : 'light',
  enable_system_proxy: true,
  enable_tun_mode: true,
  clash_core: 'verge-mihomo',
  verge_mixed_port: 7897,
  proxy_host: '127.0.0.1',
  relay_strategy: 'balanced',
  relay_tun_scopes: { preview: { mode: 'dns' } },
  relay_tun_bypass_apps: [],
  enable_auto_launch: false,
  enable_auto_check_update: false,
  enable_silent_start: false,
  enable_service_mode: true,
  enable_proxy_guard: false,
  show_traffic: true,
  enable_tray: true,
  enable_builtin_enhanced: true,
  enable_dns_settings: false,
  theme_setting: {},
  home_cards: { compact: true, pinCampus: true, pinMesh: true },
  hotkeys: [],
}
previewNetwork.tun = true
let mode = 'rule'
const ports = {
  mixed_port: 7897,
  port: 0,
  socks_port: 0,
  server: '',
  secret: null,
}
const tun = () => {
  const scope = state.relay_tun_scopes.preview
  return {
    enable: previewNetwork.tun && scope.mode !== 'off',
    stack: 'mixed',
    device: 'RelayPilotDNS',
    'auto-route': true,
    'auto-detect-interface': true,
    'strict-route': false,
    'dns-hijack': ['any:53'],
    mtu: 1500,
    'route-address': ['dns', 'custom'].includes(scope.mode)
      ? ['198.19.255.254/32', 'fdfe:dcba:9876::2/128', ...(scope.routes ?? [])]
      : [],
  }
}
function controls(includeMesh: boolean) {
  return {
    profile: 'preview',
    smartGroup: true,
    proxy: state.enable_system_proxy,
    owner: state.enable_system_proxy ? 'merged' : 'disabled',
    tun: previewNetwork.tun,
    coreReady: true,
    tunReady: state.relay_tun_scopes.preview.mode !== 'off',
    mode,
    strategy: state.relay_strategy,
    campusAuto: previewNetwork.campusAuto,
    campusInstalled: true,
    mesh: includeMesh
      ? previewNetwork.meshConnected
        ? 'connected'
        : 'stopped'
      : null,
    meshScope: includeMesh ? previewMeshIdentity : null,
  }
}

const streams = new Map<number, number>()
let nextId = 0
function stream(cmd: string, args: Args) {
  if (cmd === 'plugin:mihomo|ws_disconnect') {
    clearInterval(streams.get(args.id))
    streams.delete(args.id)
    return null
  }
  if (cmd === 'plugin:mihomo|clear_all_ws_connections') {
    streams.forEach((id) => clearInterval(id))
    streams.clear()
    return null
  }
  const id = ++nextId
  const tick = () => {
    const t = Math.floor(Date.now() / 1000) % 600
    const down = Math.round(
      870000 + 510000 * Math.sin(t / 6) + 120000 * Math.sin(t / 2),
    )
    const values: Args = {
      ws_traffic: () => ({
        up: Math.round(down / 9),
        down,
        upTotal: 81231360 + t * 71000,
        downTotal: 2700300012 + t * 972311,
      }),
      ws_memory: () => ({ inuse: 92314440, oslimit: 0 }),
      ws_connections_count: () => ({
        count: sampleConnections().connections?.length ?? 0,
      }),
      ws_connections: sampleConnections,
      ws_logs: () => ({ type: 'info', payload: '[预览] 正在显示离线网络样例' }),
    }
    const sample = values[cmd.split('|')[1]]?.()
    if (streams.has(id) && sample) args.onMessage.onmessage(sample)
  }
  streams.set(id, window.setInterval(tick, cmd.endsWith('logs') ? 8000 : 1200))
  window.setTimeout(tick, 60)
  return id
}

function simulate(cmd: string, args: Args): unknown {
  if (
    cmd.startsWith('plugin:mihomo|ws_') ||
    cmd === 'plugin:mihomo|clear_all_ws_connections'
  )
    return stream(cmd, args)
  for (const handler of [lineCommand, campusCommand, routeCommand]) {
    const result = handler(cmd, { ...args, mode })
    if (result !== undefined) return result
  }
  switch (cmd) {
    case 'plugin:app|version':
      return '4.0.0-alpha.1'
    case 'plugin:app|name':
      return 'RelayPilot 4.0 预览'
    case 'plugin:app|identifier':
      return 'app.relaypilot.offline4'
    case 'plugin:window|is_decorated':
    case 'plugin:window|is_visible':
    case 'plugin:window|is_focused':
      return true
    case 'plugin:window|is_maximized':
    case 'plugin:window|is_fullscreen':
    case 'plugin:autostart|is_enabled':
    case 'take_scene_request':
    case 'take_dns_override_notice':
      return false
    case 'plugin:window|theme':
      return state.theme_mode
    case 'plugin:window|scale_factor':
      return window.devicePixelRatio
    case 'plugin:window|inner_size':
    case 'plugin:window|outer_size':
      return { width: window.innerWidth, height: window.innerHeight }
    case 'plugin:window|set_minimizable':
    case 'plugin:window|set_theme':
    case 'plugin:window|set_background_color':
    case 'plugin:window|set_title':
    case 'plugin:webview|set_webview_background_color':
    case 'plugin:event|emit_to':
    case 'check_app_update':
    case 'get_dns_config_content':
      return null
    case 'get_runtime_state':
      return {
        mode: 'Service',
        service: 'ready',
        serviceUnavailableReason: null,
        pendingAction: null,
        sidecarAllowed: true,
        isAdmin: false,
        opInFlight: false,
        serviceUsable: true,
        tunCapable: true,
        serviceNeedsAttention: false,
      }
    case 'get_pending_failures':
      return []
    case 'get_runtime_logs':
      return {}
    case 'get_clash_info':
      return ports
    case 'get_clash_mode':
      return mode
    case 'patch_clash_mode':
      mode = args.payload
      return null
    case 'get_runtime_config':
      return {
        mode,
        'mixed-port': 7897,
        'allow-lan': false,
        ipv6: true,
        tun: tun(),
        'log-level': 'info',
        dns: { enable: true },
      }
    case 'plugin:mihomo|get_base_config':
      return {
        mode,
        mixedPort: 7897,
        port: 0,
        socksPort: 0,
        allowLan: false,
        logLevel: 'info',
        ipv6: true,
        tun: {
          ...tun(),
          autoRoute: true,
          routeAddress: tun()['route-address'],
        },
      }
    case 'plugin:mihomo|get_version':
      return { version: 'v1.19.33 · 预览', meta: true }
    case 'get_verge_config':
      return { ...state, relay_visual_rules: { preview: visualRules() } }
    case 'patch_verge_config':
      Object.assign(state, args.payload)
      return null
    case 'get_sys_proxy':
      return {
        enable: state.enable_system_proxy,
        server: '127.0.0.1:7897',
        bypass: 'localhost',
      }
    case 'get_auto_proxy':
      return { enable: false, url: '' }
    case 'get_network_controls':
      return controls(args.includeMesh)
    case 'get_relay_proxy_owner':
      return controls(false).owner
    case 'apply_network_change': {
      const c = args.change
      state.enable_system_proxy = c.proxy ?? state.enable_system_proxy
      state.enable_tun_mode = previewNetwork.tun = c.tun ?? previewNetwork.tun
      mode = c.mode ?? mode
      state.relay_strategy = c.strategy ?? state.relay_strategy
      setStrategy(state.relay_strategy)
      previewNetwork.campusAuto = c.campusAuto ?? previewNetwork.campusAuto
      previewNetwork.meshConnected = c.mesh ?? previewNetwork.meshConnected
      explain('演示状态已更新，系统网络保持不变')
      return 'applied'
    }
    case 'get_tun_settings':
      return { tun: tun(), bypassApps: state.relay_tun_bypass_apps }
    case 'save_profile_tun_scope':
      state.relay_tun_scopes[args.profile] = args.scope
      return null
    case 'get_app_uptime':
      return Math.floor(performance.now())
    case 'get_runtime_proxy_chain_config':
      return ''
    case 'get_system_info':
      return { os: 'Windows', version: '11', arch: 'x86_64', name: '预览设备' }
    default:
      if (!cmd.match(/^(get_|check_|plugin:window\|)/))
        explain('独立预览不执行此操作，系统设置未更改')
      throw new Error('预览模式下此操作不可用')
  }
}

mockWindows('main')
mockIPC(
  async (cmd, args) => {
    const result = simulate(cmd, (args ?? {}) as Args)
    if (
      [
        'select_relay_group_node',
        'plugin:mihomo|select_node_for_group',
      ].includes(cmd)
    ) {
      void import('../src/services/query-client').then(
        ({ revalidateQueries }) =>
          revalidateQueries([['getProxyView'], 'relaypilot-line']),
      )
    }
    return structuredClone(result)
  },
  { shouldMockEvents: true },
)

import('../src/main').catch((error) => {
  const overlay = document.getElementById('initial-loading-overlay')!
  overlay.textContent = String(error)
})
