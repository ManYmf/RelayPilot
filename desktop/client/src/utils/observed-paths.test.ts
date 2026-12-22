import { expect, it } from 'vitest'

import { observedPaths, pathQuery } from './observed-paths'

it('matches only the requested host or executable, preserves different routes and leaves the snapshot intact', () => {
  const row = {
    metadata: { host: 'Lib.School.Example.', process: 'Browser.EXE' },
    chains: ['node', 'group'],
    rule: 'RuleSet',
    rulePayload: 'Library',
    start: '',
  }
  const other = {
    ...row,
    metadata: { ...row.metadata, host: 'notlib.school.example' },
  }
  const rows = [row, other, row, { ...row, chains: ['DIRECT'] }]
  const result = observedPaths(rows, 'lib.school.example', false)
  expect(result.map((path) => [path.chain, path.count])).toEqual([
    [['group', 'node'], 2],
    [['DIRECT'], 1],
  ])
  expect(row.chains).toEqual(['node', 'group'])
  expect(observedPaths(rows, 'browser.exe', true)[0].count).toBe(3)
  expect(pathQuery('https://site.example/path', false)).toBeNull()
  expect(pathQuery('C:/Apps/app.exe', true)).toBeNull()
})
