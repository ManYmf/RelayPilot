import { describe, expect, it } from 'vitest'

import type { Workspace } from './workspaces'
import { byRecent, safeSite, validFolder, validWorkspace } from './workspaces'

const hex = 'a'.repeat(64)

const base: Workspace = {
  id: 'w1',
  title: 'Primary',
  tool: 'code',
  identity: hex,
  location: 'C:\\Users\\Jane Doe\\My Projects',
  favorite: false,
  opened: null,
}

const item = (overrides: Record<string, unknown> = {}) => ({
  ...base,
  ...overrides,
})

describe('safeSite', () => {
  it('accepts absolute HTTPS sites without query, hash, credentials, or spaces', () => {
    expect(safeSite('https://example.com')).toBe(true)
    expect(safeSite('https://example.com/team/My-Project')).toBe(true)
    expect(safeSite('https://example.com:8443/path')).toBe(true)
    expect(safeSite('HTTPS://EXAMPLE.COM')).toBe(true)
  })

  it('rejects other schemes and scheme look-alikes', () => {
    expect(safeSite('http://example.com')).toBe(false)
    expect(safeSite('ftp://example.com')).toBe(false)
    expect(safeSite('example.com')).toBe(false)
    expect(safeSite('https:/example.com')).toBe(false)
    expect(safeSite('https:\\\\example.com')).toBe(false)
    expect(safeSite('https://')).toBe(false)
    expect(safeSite('https:///example.org')).toBe(false)
  })

  it('rejects spaces and backslashes anywhere in the URL', () => {
    expect(safeSite('https://example.com/my project')).toBe(false)
    expect(safeSite(' https://example.com')).toBe(false)
    expect(safeSite('https://example.com\\path')).toBe(false)
  })

  it('rejects queries and fragments', () => {
    expect(safeSite('https://example.com?utm=1')).toBe(false)
    expect(safeSite('https://example.com/path?x=1')).toBe(false)
    expect(safeSite('https://example.com/path#section')).toBe(false)
  })

  it('rejects URL credentials, including an @ in the authority', () => {
    expect(safeSite('https://user@example.com')).toBe(false)
    expect(safeSite('https://user:pass@example.com')).toBe(false)
    expect(safeSite('https://example.com@evil.test')).toBe(false)
  })

  it('rejects empty and malformed values', () => {
    expect(safeSite('')).toBe(false)
    expect(safeSite('https://exa mple.com')).toBe(false)
  })
})

describe('validFolder', () => {
  it('accepts absolute Windows paths with spaces', () => {
    expect(validFolder('C:\\Users\\Jane Doe\\My Projects')).toBe(true)
    expect(validFolder('c:\\tmp\\my app')).toBe(true)
    expect(validFolder('C:/Users/Jane Doe/My Projects')).toBe(true)
  })

  it('accepts absolute Unix paths with spaces', () => {
    expect(validFolder('/home/jane/My Projects')).toBe(true)
    expect(validFolder('/Volumes/My Drive/Projects')).toBe(true)
  })

  it('rejects UNC and look-alike Windows roots', () => {
    expect(validFolder('\\\\server\\share')).toBe(false)
    expect(validFolder('\\\\server\\share\\folder')).toBe(false)
    expect(validFolder('\\\\?\\C:\\Users')).toBe(false)
    expect(validFolder('C://Users')).toBe(false)
  })

  it('rejects relative paths and schemes', () => {
    expect(validFolder('Users/Jane')).toBe(false)
    expect(validFolder('../etc')).toBe(false)
    expect(validFolder('file:///C:/Users')).toBe(false)
    expect(validFolder('https://example.com')).toBe(false)
  })

  it('rejects traversal through dot segments', () => {
    expect(validFolder('/home/../etc')).toBe(false)
    expect(validFolder('/home/./etc')).toBe(false)
    expect(validFolder('C:\\Users\\..\\Windows')).toBe(false)
  })

  it('rejects invalid Windows characters', () => {
    expect(validFolder('/home/user:name')).toBe(false)
    expect(validFolder('/home/user*name')).toBe(false)
    expect(validFolder('/home/user?name')).toBe(false)
    expect(validFolder('/home/user"name')).toBe(false)
    expect(validFolder('/home/user|name')).toBe(false)
    expect(validFolder('/home/user<name')).toBe(false)
    expect(validFolder('/home/user>name')).toBe(false)
  })

  it('rejects segments ending in a dot or space', () => {
    expect(validFolder('/tmp/report.')).toBe(false)
    expect(validFolder('/home/user /docs')).toBe(false)
    expect(validFolder('C:\\Users\\Jane.\\Docs')).toBe(false)
  })

  it('enforces the 512-byte path limit', () => {
    expect(validFolder('/' + 'a'.repeat(511))).toBe(true)
    expect(validFolder('/' + 'a'.repeat(512))).toBe(false)
  })
})

describe('validWorkspace', () => {
  it('accepts valid code, SSH, and web workspaces', () => {
    expect(validWorkspace(item())).toBe(true)
    expect(validWorkspace(item({ tool: 'ssh', location: '' }))).toBe(true)
    expect(
      validWorkspace(
        item({
          tool: 'web',
          identity: '',
          location: 'https://example.com/team',
        }),
      ),
    ).toBe(true)
  })

  it('rejects non-records and malformed base fields', () => {
    expect(validWorkspace(null)).toBe(false)
    expect(validWorkspace([])).toBe(false)
    expect(validWorkspace('workspace')).toBe(false)
    expect(validWorkspace(item({ id: '' }))).toBe(false)
    expect(validWorkspace(item({ id: 'x'.repeat(65) }))).toBe(false)
    expect(validWorkspace(item({ title: ' padded ' }))).toBe(false)
    expect(validWorkspace(item({ tool: 'git' }))).toBe(false)
    expect(validWorkspace(item({ favorite: 'false' }))).toBe(false)
    expect(validWorkspace(item({ identity: null }))).toBe(false)
    expect(validWorkspace(item({ location: null }))).toBe(false)
  })

  it('accepts only null or safe integer opened values', () => {
    expect(validWorkspace(item({ opened: null }))).toBe(true)
    expect(validWorkspace(item({ opened: 0 }))).toBe(true)
    expect(validWorkspace(item({ opened: 1.5 }))).toBe(false)
    expect(validWorkspace(item({ opened: 2 ** 53 }))).toBe(false)
    expect(validWorkspace(item({ opened: '1' }))).toBe(false)
  })

  it('requires web workspaces to have no identity and a safe site', () => {
    expect(
      validWorkspace(
        item({ tool: 'web', identity: 'x', location: 'https://example.com' }),
      ),
    ).toBe(false)
    expect(
      validWorkspace(
        item({ tool: 'web', identity: '', location: 'http://example.com' }),
      ),
    ).toBe(false)
    expect(
      validWorkspace(
        item({
          tool: 'web',
          identity: '',
          location: 'https://user:pass@example.com',
        }),
      ),
    ).toBe(false)
    expect(
      validWorkspace(
        item({
          tool: 'web',
          identity: '',
          location: 'https://example.com?q=1',
        }),
      ),
    ).toBe(false)
  })

  it('requires code workspaces to have a hex identity and valid folder', () => {
    expect(validWorkspace(item({ identity: 'A'.repeat(64) }))).toBe(false)
    expect(validWorkspace(item({ identity: 'a'.repeat(63) }))).toBe(false)
    expect(validWorkspace(item({ location: '' }))).toBe(false)
    expect(validWorkspace(item({ location: '\\\\server\\share' }))).toBe(false)
  })

  it('rejects unexpected locations for SSH, SFTP, and RDP tools', () => {
    for (const tool of ['ssh', 'sftp', 'rdp'] as const) {
      expect(validWorkspace(item({ tool, location: '' }))).toBe(true)
      expect(
        validWorkspace(item({ tool, location: 'server.example.com:22' })),
      ).toBe(false)
      expect(
        validWorkspace(item({ tool, location: 'https://example.com' })),
      ).toBe(false)
      expect(
        validWorkspace(item({ tool, identity: 'not-hex', location: '' })),
      ).toBe(false)
    }
  })
})

describe('byRecent', () => {
  it('sorts by opened descending with null treated as zero', () => {
    const items = [
      item({ id: 'a', opened: 1 }),
      item({ id: 'b', opened: 3 }),
      item({ id: 'c', opened: null }),
    ] as Workspace[]

    expect(byRecent(items).map(({ id }) => id)).toEqual(['b', 'a', 'c'])
  })

  it('does not mutate the input and returns a new array', () => {
    const items = [
      item({ id: 'a', opened: 1 }),
      item({ id: 'b', opened: 2 }),
    ] as Workspace[]
    const result = byRecent(items)

    expect(result).not.toBe(items)
    expect(items.map(({ id }) => id)).toEqual(['a', 'b'])
  })

  it('preserves input order for equal opened values', () => {
    const items = [
      item({ id: 'a', opened: null }),
      item({ id: 'b', opened: 0 }),
      item({ id: 'c', opened: 0 }),
    ] as Workspace[]

    expect(byRecent(items).map(({ id }) => id)).toEqual(['a', 'b', 'c'])
  })

  it('handles empty lists', () => {
    expect(byRecent([])).toEqual([])
  })
})
