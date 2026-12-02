import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { findAptCacheProblems } from './ci-apt-wiring'

const workflow = readFileSync(resolve(__dirname, '../../.github/workflows/ci.yml'), 'utf8')

const mutate = (from: string | RegExp, to: string): string => {
  const mutant = workflow.replace(from, to)
  expect(mutant).not.toBe(workflow)
  return mutant
}

describe('the cached apt packages of integration-tests', () => {
  it('are checked before they are installed, and written only by main', () => {
    expect(findAptCacheProblems(workflow)).toEqual([])
  })

  it.each<[string, string | RegExp, string]>([
    ['the check is removed', /\n +sudo bash scripts\/ci-verify-apt-archives\.sh .*\n.*tee .*/, ''],
    ['the check is a comment', 'sudo bash scripts/ci-verify', '# sudo bash scripts/ci-verify'],
    ['a failed check is ignored', 'ffmpeg-check.txt"\n', 'ffmpeg-check.txt" || true\n'],
    ['the pipe hides the check', /\n +set -o pipefail.*/, ''],
    [
      'the check does not stop the job',
      'id: ffmpeg-cache',
      'id: ffmpeg-cache\n        continue-on-error: true'
    ],
    [
      'the install runs after a failure',
      '- name: ffmpeg for the cleaner of video and audio\n',
      '- name: ffmpeg for the cleaner of video and audio\n        if: always()\n'
    ],
    [
      'a package is installed before the check',
      '      - name: Image of the runner\n',
      '      - run: sudo apt-get install --yes ffmpeg\n      - name: Image of the runner\n'
    ],
    ['a pull request can write', "github.event_name == 'push' && github.ref", 'github.ref'],
    ['any branch can write', " && github.ref == 'refs/heads/main'", ''],
    ['an or opens the save', "steps.ffmpeg-packages.outputs.prefix != '' &&", 'true ||'],
    ['the cache saves by itself', 'actions/cache/restore@', 'actions/cache@'],
    ['apt lists the packages with MD5', ' -o Acquire::ForceHash=sha256', ''],
    ['the restore has no limit', /(id: ffmpeg-cache\n) +timeout-minutes: 3\n/, '$1']
  ])('is a problem when %s', (_, from, to) => {
    expect(findAptCacheProblems(mutate(from, to))).not.toEqual([])
  })
})
