import type { SweepExit } from './sealed-sweep.runner'

// What is left, counted by a role that row security does not hide rows from. Not wired yet: it reuses the guard of the count of the format 1,
// which is being changed. Until then the command fails closed: it never answers that nothing is left.
export function sealedSweepVerdict(write: (line: string) => void): Promise<SweepExit> {
  write('could not count what is left: run pnpm sealed:count-format1')
  return Promise.resolve(2)
}
