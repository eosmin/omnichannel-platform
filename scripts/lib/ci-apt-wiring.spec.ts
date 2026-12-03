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

  it('accept a new version of the cache action, the same in both steps', () => {
    const bumped = mutate(/(actions\/cache\/(?:restore|save)@)[0-9a-f]{40}/g, `$1${'a'.repeat(40)}`)

    expect(findAptCacheProblems(bumped)).toEqual([])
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
    [
      'the index is read with the cached folder',
      '-o Dir::Cache::Archives="$empty"',
      '-o Dir::Cache::Archives="$archives"'
    ],
    ['the empty folder is the cached one', 'empty=$(mktemp -d)', 'empty=$archives'],
    [
      'the folder changes after the check',
      /(tee "\$RUNNER_TEMP\/ffmpeg-check\.txt"\n)/,
      '$1          archives=/tmp\n'
    ],
    [
      'the whole job can be skipped',
      '  integration-tests:\n',
      '  integration-tests:\n    if: false\n'
    ],
    [
      'the whole job can fail and pass',
      '  integration-tests:\n',
      '  integration-tests:\n    continue-on-error: true\n'
    ],
    ['an unchecked restore is saved', /\n +grep -q '\^apt archives: '.*/, ''],
    ['the download has no limit', /\n +timeout-minutes: 7/, ''],
    [
      'apt installs before the check',
      '      - name: Image of the runner\n',
      '      - run: sudo apt install --yes ffmpeg\n      - name: Image of the runner\n'
    ],
    [
      'dpkg installs the cache before the check',
      '      - name: Download what the cache of ffmpeg lacks\n',
      '      - run: sudo dpkg -i "$HOME"/.apt-ffmpeg/*.deb\n      - name: Download what the cache of ffmpeg lacks\n'
    ],
    [
      'the job is skipped by a key after its steps',
      '\n  # The tenant isolation suite',
      '\n    if: false\n\n  # The tenant isolation suite'
    ],
    [
      'the job waits for another',
      '  integration-tests:\n',
      '  integration-tests:\n    needs: nothing\n'
    ],
    ['the key is quoted', '  integration-tests:\n', "  integration-tests:\n    'if': false\n"],
    [
      'the job changes the shell',
      '  integration-tests:\n',
      "  integration-tests:\n    defaults: { run: { shell: 'bash {0} || true' } }\n"
    ],
    [
      'the workflow changes the shell',
      '\njobs:\n',
      '\ndefaults:\n  run:\n    shell: sh\n\njobs:\n'
    ],
    [
      'bash runs a file first',
      '      DB_APP_PASSWORD:',
      '      BASH_ENV: ./x.sh\n      DB_APP_PASSWORD:'
    ],
    [
      'an install hides behind a quoted #',
      '      - name: Image of the runner\n',
      '      - run: echo " # x"; sudo apt-get install -y y\n      - name: Image of the runner\n'
    ],
    [
      'save and restore are of different versions',
      /(actions\/cache\/save@)[0-9a-f]{40}/,
      `$1${'0'.repeat(40)}`
    ],
    ['apt lists the packages with MD5', ' -o Acquire::ForceHash=sha256', ''],
    [
      'the download is told another hash',
      '--download-only -o Dir::Cache::Archives',
      '--download-only -o Acquire::ForceHash=md5sum -o Dir::Cache::Archives'
    ],
    ['the restore has no limit', /(id: ffmpeg-cache\n) +timeout-minutes: 3\n/, '$1']
  ])('is a problem when %s', (_, from, to) => {
    expect(findAptCacheProblems(mutate(from, to))).not.toEqual([])
  })
})
