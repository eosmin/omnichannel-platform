// The repository is public: nothing tracked may point at the private notes of the owner or at a home
// directory of a machine. Every pattern is written so that it does not match its own source (`[-]`),
// which keeps this file under the same check.

export const PRIVATE_REFERENCE_PATTERNS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'private notes folder', pattern: /qa[-]reportes[\w.-]*/gi },
  { name: 'private notes folder', pattern: /~[/]qa[-][\w.-]*/gi },
  { name: 'private notes folder', pattern: /\bQA[ ]folder\b/gi },
  // A batch of a private triage, in a note or in the name of a branch
  { name: 'private triage batch', pattern: /\bLOTE[-][1-9]\d?\b|\bfix[/][\w-]*lote\d[\w-]*/g },
  // The id of a session of a private tool, as it is written beside the word
  { name: 'private session id', pattern: /(?<=\bsessions?\b[^[\]\n]{0,20})\[[0-9a-f]{6}\]/gi },
  // A Windows home, also as Linux mounts it, and a macOS one: whatever comes before it
  {
    name: 'home directory path',
    pattern:
      /(?:\b[a-z]:[\\/]{1,2}users[\\/]{1,2}|\/mnt\/[a-z]\/users\/)[\p{L}\p{N}_][\p{L}\p{N}_.-]*/giu
  },
  {
    name: 'home directory path',
    pattern: /(?<![:/\\]|\/mnt\/[a-z])\/Users\/[\p{L}\p{N}_][\p{L}\p{N}_.-]*/gu
  },
  // `/home/` is also a route of a web page, and `node` and `runner` are users of containers
  {
    name: 'home directory path',
    pattern:
      /(?<![\w.-])\/home\/(?!(?:node|runner)(?![\p{L}\p{N}_.-]))[\p{L}\p{N}_][\p{L}\p{N}_.-]*/gu
  }
]

export interface PrivateReference {
  file: string
  // 1-based; 0 is the name of the file itself
  line: number
  match: string
  name: string
}

export interface PublicTextException {
  file: string
  // The exact text a pattern matched
  match: string
  reason: string
}

export function findPrivateReferences(file: string, text: string): PrivateReference[] {
  return [file, ...text.split('\n')].flatMap((content, line) =>
    PRIVATE_REFERENCE_PATTERNS.flatMap(({ name, pattern }) =>
      Array.from(content.matchAll(pattern), ([match]) => ({ file, line, match, name }))
    )
  )
}

export function checkPublicText(
  files: readonly { file: string; text: string }[],
  exceptions: readonly PublicTextException[]
): { findings: PrivateReference[]; staleExceptions: PublicTextException[] } {
  const used = new Set<PublicTextException>()
  const findings = files
    .flatMap(({ file, text }) => findPrivateReferences(file, text))
    .filter(found => {
      const exception = exceptions.find(
        ({ file, match }) => file === found.file && match === found.match
      )
      if (exception !== undefined) used.add(exception)
      return exception === undefined
    })
  return { findings, staleExceptions: exceptions.filter(exception => !used.has(exception)) }
}
