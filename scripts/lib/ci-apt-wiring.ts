// The cached ffmpeg packages of `integration-tests` are installed with sudo. What makes that safe is wiring in
// `.github/workflows/ci.yml` that nothing else would miss if it were removed or changed, so it is pinned here, line
// by line (comments aside): a change to these steps is made in both places, on purpose. It is read as text because
// the repository has no YAML parser.

/** From the restore of the cache to the install, as they stand under `steps:` */
const PINNED = [
  '- name: Image of the runner',
  '  id: runner-image',
  '  run: echo "os=${ImageOS:-unknown}" >> "$GITHUB_OUTPUT"',
  '- name: Restore the packages of ffmpeg',
  '  id: ffmpeg-cache',
  '  timeout-minutes: 3',
  '  env:',
  '    SEGMENT_DOWNLOAD_TIMEOUT_MINS: 2',
  '  uses: actions/cache/restore@<sha>',
  '  with:',
  '    path: ~/.apt-ffmpeg/*.deb',
  '    key: apt-ffmpeg-${{ steps.runner-image.outputs.os }}-newest',
  '    restore-keys: apt-ffmpeg-${{ steps.runner-image.outputs.os }}-',
  '- name: Download what the cache of ffmpeg lacks',
  '  timeout-minutes: 7',
  '  env:',
  '    RESTORED_KEY: ${{ steps.ffmpeg-cache.outputs.cache-matched-key }}',
  '  run: |',
  '    archives="$HOME/.apt-ffmpeg"',
  '    mkdir -p "$archives/partial"',
  '    echo "apt cache restored: ${RESTORED_KEY:-none (miss)}"',
  '    empty=$(mktemp -d)',
  '    mkdir "$empty/partial"',
  '    net=(-o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30)',
  '    want=(install --yes --no-install-recommends ffmpeg)',
  '    sudo apt-get "${net[@]}" update',
  '    sudo apt-get "${want[@]}" -qq --print-uris -o Acquire::ForceHash=sha256 -o Dir::Cache::Archives="$empty" > "$RUNNER_TEMP/ffmpeg-uris.txt" ||',
  '      : > "$RUNNER_TEMP/ffmpeg-uris.txt"',
  '    set -o pipefail',
  '    sudo bash scripts/ci-verify-apt-archives.sh "$RUNNER_TEMP/ffmpeg-uris.txt" "$archives" |',
  '      tee "$RUNNER_TEMP/ffmpeg-check.txt"',
  '    sudo apt-get "${net[@]}" "${want[@]}" --download-only -o Dir::Cache::Archives="$archives"',
  '- name: Name the packages of ffmpeg',
  '  id: ffmpeg-packages',
  "  if: '!cancelled()'",
  '  run: |',
  '    check="$RUNNER_TEMP/ffmpeg-check.txt"',
  '    if [ -f "$check" ] && ! grep -q \', 0 discarded\' "$check"; then',
  '      echo "stale=true" >> "$GITHUB_OUTPUT"',
  '    fi',
  '    grep -q \'^apt archives: \' "$check" 2>/dev/null || exit 0',
  "    list=$(find \"$HOME/.apt-ffmpeg\" -maxdepth 1 -name '*.deb' -printf '%f\\n' | LC_ALL=C sort)",
  '    if [ -n "$list" ]; then',
  '      digest=$(sha256sum <<< "$list" | cut -c1-16)',
  '      echo "prefix=apt-ffmpeg-${{ steps.runner-image.outputs.os }}-$digest-" >> "$GITHUB_OUTPUT"',
  '    fi',
  '- name: Save the packages of ffmpeg',
  '  if: >-',
  "    !cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' &&",
  "    steps.ffmpeg-packages.outputs.prefix != '' &&",
  "    (steps.ffmpeg-packages.outputs.stale == 'true' ||",
  '    !startsWith(steps.ffmpeg-cache.outputs.cache-matched-key, steps.ffmpeg-packages.outputs.prefix))',
  '  uses: actions/cache/save@<sha>',
  '  with:',
  '    path: ~/.apt-ffmpeg/*.deb',
  '    key: ${{ steps.ffmpeg-packages.outputs.prefix }}${{ github.run_id }}-${{ github.run_attempt }}',
  '- name: ffmpeg for the cleaner of video and audio',
  '  timeout-minutes: 3',
  '  run: |',
  '    sudo apt-get install --yes --no-install-recommends -o Dir::Cache::Archives="$HOME/.apt-ffmpeg" ffmpeg',
  '    test -x /usr/bin/ffmpeg && test -x /usr/bin/ffprobe'
].join('\n')

const JOB = 'integration-tests'
// Any other key (`if`, `needs`, `continue-on-error`, `defaults`...) could skip the job or change how its steps run
const JOB_KEYS = ['runs-on', 'timeout-minutes', 'services', 'env', 'steps']
// A new version of the action (Dependabot) is not a change of the wiring
const ACTION_SHA = /(actions\/cache\/(?:restore|save)@)([0-9a-f]{40})/g
const INSTALLS = /\b(apt|apt-get|dpkg)\b|\.apt-ffmpeg/g

/** The text without comments or blank lines, with the indentation of a step removed */
function codeOf(block: string): string {
  return block
    .split('\n')
    .filter(line => line.trim() !== '' && !/^\s*#/.test(line))
    .map(line => line.replace(/\s+#\s.*$/, '').replace(/^ {6}/, ''))
    .join('\n')
}

export function findAptCacheProblems(workflow: string): string[] {
  const [, after = ''] = workflow.split(`\n  ${JOB}:\n`)
  const [block = ''] = after.split(/\n {2}(?=[\w-]+:\n)/)
  const [, steps = ''] = block.split('\n    steps:\n')
  const shas = new Set([...steps.matchAll(ACTION_SHA)].map(match => match[2]))
  const code = `\n${codeOf(steps).replace(ACTION_SHA, '$1<sha>')}\n`
  const parts = code.split(`\n${PINNED}\n`)
  const problems: string[] = []

  const keys = [...block.matchAll(/^ {4}([^ #\n-][^:\n]*):/gm)].map(match => match[1] ?? '')
  if (keys.some(key => !JOB_KEYS.includes(key))) {
    problems.push(`${JOB} is a required check: it takes no key but ${JOB_KEYS.join(', ')}`)
  }
  if (/^defaults:|\bBASH_ENV\b/m.test(workflow)) {
    problems.push('the shell of the steps must not be changed from outside them')
  }
  if (parts.length !== 2 || shas.size !== 1) {
    problems.push(
      'the steps that restore, check, save and install the packages are not the pinned ones'
    )
  }
  // The step right after them could otherwise add keys to the install step
  if (parts.length === 2 && !/^(- |$)/.test(parts[1] ?? '')) {
    problems.push('the install step has more than its pinned lines')
  }
  // Counted with the trailing comments in, since a `#` inside quotes is not one
  const written = steps.replace(/^\s*#.*$/gm, '')
  if ((written.match(INSTALLS) ?? []).length !== (PINNED.match(INSTALLS) ?? []).length) {
    problems.push('no other step may install packages or touch their cache')
  }
  return problems
}
