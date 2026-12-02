// The cached ffmpeg packages of `integration-tests` are installed with sudo. What makes that safe is wiring in
// `.github/workflows/ci.yml` that nothing else would miss if it were removed, so it is read here (as text: the
// repository has no YAML parser).

const CHECK = [
  'set -o pipefail',
  'sudo bash scripts/ci-verify-apt-archives.sh "$RUNNER_TEMP/ffmpeg-uris.txt" "$archives" |',
  'tee "$RUNNER_TEMP/ffmpeg-check.txt"'
].join('\n')

const SAVE_IF =
  "!cancelled() && github.event_name == 'push' && github.ref == 'refs/heads/main' && " +
  "steps.ffmpeg-packages.outputs.prefix != '' && " +
  "(steps.ffmpeg-packages.outputs.stale == 'true' || " +
  '!startsWith(steps.ffmpeg-cache.outputs.cache-matched-key, steps.ffmpeg-packages.outputs.prefix))'

/** The steps of a job, without comments, each line trimmed */
function stepsOf(workflow: string, job: string): string[] {
  const [, after = ''] = workflow.split(`\n  ${job}:\n`)
  const [block = ''] = after.split(/\n {2}(?=[\w-]+:\n)/)
  const [, steps = ''] = block.split('\n    steps:\n')
  const code = steps
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .map(line => line.replace(/\s+#\s.*$/, ''))
    .join('\n')
  return code
    .split(/^ {6}- /m)
    .filter(step => step.trim() !== '')
    .map(step =>
      step
        .split('\n')
        .map(line => line.trim())
        .join('\n')
    )
}

export function findAptCacheProblems(workflow: string): string[] {
  const steps = stepsOf(workflow, 'integration-tests')
  const problems: string[] = []
  const skips = (step: string): boolean => /^(if|continue-on-error):/m.test(step)

  const check = steps.findIndex(step => step.includes(`\n${CHECK}\n`))
  const checkStep = steps[check]
  if (checkStep === undefined) {
    problems.push('no step runs the check of the cached packages, with pipefail')
  } else if (
    skips(checkStep) ||
    !checkStep.slice(checkStep.indexOf(CHECK)).includes('--download-only')
  ) {
    problems.push('the step of the check can be skipped, or downloads before it checks')
  }

  const installs = steps.flatMap((step, index) =>
    /apt-get\b.*(\binstall\b|"\$\{want\[@\]\}")/.test(step) && index !== check
      ? [{ step, index }]
      : []
  )
  if (installs.length !== 1 || installs.some(({ step, index }) => index < check || skips(step))) {
    problems.push('the only install must come after the check, and only if it passed')
  }

  // apt prints md5sum with --print-uris unless a hash is asked for, and the check refuses it
  if (!/--print-uris -o Acquire::ForceHash=sha256 /.test(checkStep ?? '')) {
    problems.push('the index of the packages must be listed with sha256')
  }

  const cached = steps.filter(step => step.includes('path: ~/.apt-ffmpeg'))
  const restore = cached.filter(step => step.includes('uses: actions/cache/restore@'))
  const save = cached.filter(step => step.includes('uses: actions/cache/save@'))
  if (cached.length !== 2 || restore.length !== 1 || save.length !== 1) {
    problems.push('the packages need one restore step and one save step, and no other cache step')
  }
  if (restore.some(step => skips(step) || !/^timeout-minutes: \d+$/m.test(step))) {
    problems.push('the restore needs a time limit, and no way to ignore its failure')
  }
  const condition = /^if: >-\n([\s\S]*?)\nuses:/m.exec(save[0] ?? '')?.[1]?.replace(/\n/g, ' ')
  if (condition !== SAVE_IF) {
    problems.push('the packages must be saved only by a push to main')
  }
  return problems
}
