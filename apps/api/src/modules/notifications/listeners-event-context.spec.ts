import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import * as ts from 'typescript'

// Every handler of a domain event runs after the commit, outside the transaction that made the event true, so with RLS_CONTEXT on it
// reads no row (or fails WITH CHECK) unless its work is wrapped in the context of the store or organization the event carries
// (EventContext, #745: @InEventStore / @InEventOrganization). This reads the source of EVERY listener of apps/ and libs/ (it needs no
// database). EVERY handler must declare its coverage: there is no list of exceptions (it was emptied in Q6; a new bare handler fails).
// A handler counts as wrapped with the decorator (@InEventStore / @InEventOrganization), OR when its body REACHES a call `x.inStore(` /
// `inEventStore(` / `inOrganization(` / `inOrganizationOfStore(` / `inUser(` / `forStore(` / `forOrganization(` on ANOTHER object (read from the
// TypeScript syntax tree: a comment, a string, a branch that never runs (`if (false)`) or the code after a `return` / `throw` does not count), or
// through a method of its own class that opens one: `this.helper(` counts only when the helper itself opens, so a helper named `inStore` that just
// runs the work covers nothing.
// A handler marked `@EventContextNotNeeded('reason')` (it only moves a socket or Redis) counts as declared when the reason is not empty and
// neither the handler (signature included) nor a method of its class that it calls through `this.` names prisma* / PrismaService / tenantTransaction / transaction / client / db / repo.
// Limits of the walk, to be read in review (it proves a context CAN be opened, not that every path opens it): a call needs a receiver
// (`x.inStore(`; a bare imported helper is not seen); any branch that opens counts, even if another branch reads the database bare;
// only `if (true/false/0/null/undefined)` and the code after a `return` / `throw` / `break` / `continue` in a block are cut: `false && x`,
// `cond ? a : x`, `while (false)`, code after an `if` whose branches all return, a `case` clause, and a closure that is defined and never
// called still count. The marker is a declaration checked by name only (the four names above): a handler marked as socket-only that reads
// the database through another member (`this.orders.findMany()`) passes, so a reviewer reads every marked handler.
// A handler that hands the work to an object that opens the context for each step (`@EventContextDelegated('reason')`, in libs/core/database) is covered
// when the call is `this.<held object>.<method>(` (a constructor parameter), its class is in the repository and THAT METHOD opens a context (its body, or a
// method of its class that opens: see methodOpens), and the handler reads no table itself. Said so, a logger, a queue or an object that is not held fails.
// NOT covered by this check: a listener registered with `emitter.on(...)` / `onAny(...)` (WebhookDispatcher), tracked in the plan.
// Debt with owners: docs/IMPLEMENTATION_PLAN.md, "Event listeners with no context".
const ROOT = join(__dirname, '..', '..', '..', '..', '..')
const WRAPPERS = new Set(['InEventStore', 'InEventOrganization'])
interface Handler {
  file: string
  line: number
  event: string
  wrapped: boolean
}

// A call on a receiver (`this.events.inStore(`, `jobs.forStore(`), never a bare word
const OPENING_CALLS = new Set([
  'inStore',
  'inEventStore',
  'inOrganization',
  'inOrganizationOfStore',
  'inUser',
  'forStore',
  'forOrganization'
])

const isConstantFalse = (node: ts.Expression): boolean => {
  if (ts.isParenthesizedExpression(node)) return isConstantFalse(node.expression)
  return (
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isNumericLiteral(node) && Number(node.text) === 0) ||
    (ts.isIdentifier(node) && node.text === 'undefined')
  )
}
const isConstantTrue = (node: ts.Expression): boolean => {
  if (ts.isParenthesizedExpression(node)) return isConstantTrue(node.expression)
  return (
    node.kind === ts.SyntaxKind.TrueKeyword ||
    (ts.isNumericLiteral(node) && Number(node.text) !== 0)
  )
}
const endsFlow = (node: ts.Node): boolean =>
  ts.isReturnStatement(node) ||
  ts.isThrowStatement(node) ||
  ts.isBreakStatement(node) ||
  ts.isContinueStatement(node)

// Does this code REACH a call that opens a context: not one in a comment or a string (they are no nodes), not one under a constant
// false condition, not one after a return or a throw in the same block. A call that is named like an opening (`inStore(`) opens only when its
// receiver is another object (`this.events.inStore(`): on `this` it is a helper of the class, and it opens only if the helper itself opens
// (`opensThis` says so): a helper that just runs the work (`return work()`) does not make a handler covered. `opensThis` also resolves the other
// calls on `this`, so `track(() => this.preferencesOf(id))` is covered when `preferencesOf` opens.
function reachesOpeningCall(root: ts.Node, opensThis?: (name: string) => boolean): boolean {
  const visit = (node: ts.Node): boolean => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const name = node.expression.name.text
      const onThis = node.expression.expression.kind === ts.SyntaxKind.ThisKeyword
      if (OPENING_CALLS.has(name) && !onThis) return true
      if (onThis && opensThis?.(name) === true) return true
    }
    if (ts.isIfStatement(node)) {
      if (isConstantFalse(node.expression)) {
        return node.elseStatement !== undefined && visit(node.elseStatement)
      }
      if (isConstantTrue(node.expression)) return visit(node.thenStatement)
    }
    if (ts.isBlock(node)) {
      for (const statement of node.statements) {
        if (visit(statement)) return true
        if (endsFlow(statement)) return false
      }
      return false
    }
    return ts.forEachChild(node, child => (visit(child) ? true : undefined)) === true
  }
  return visit(root)
}

// Does this method of a class open a context: in its own body, or through a method of its class that it calls through `this.`, to any depth
// (the same limits: a branch, a closure that never runs). What is called on another object is not followed.
const methodOpens = (method: ts.MethodDeclaration): boolean => {
  const owner = method.parent
  const methods = new Map<string, ts.MethodDeclaration>()
  if (ts.isClassLike(owner)) {
    for (const member of owner.members) {
      if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
        methods.set(member.name.text, member)
      }
    }
  }
  const seen = new Set<ts.MethodDeclaration>()
  const opens = (current: ts.MethodDeclaration): boolean => {
    if (seen.has(current) || current.body === undefined) return false
    seen.add(current)
    return reachesOpeningCall(current.body, name => {
      const next = methods.get(name)
      return next !== undefined && opens(next)
    })
  }
  return opens(method)
}

const decoratorName = (decorator: ts.Decorator): string | undefined => {
  const expression = ts.isCallExpression(decorator.expression)
    ? decorator.expression.expression
    : decorator.expression
  return ts.isIdentifier(expression) ? expression.text : undefined
}

// The marker of a handler that needs no context because it never touches the database (a socket, Redis): it counts as declared ONLY
// with a reason that is not empty and code that names none of these (the handler, and the methods of its class it calls through `this.`).
const DATABASE_NAMES = new Set([
  'tenantTransaction',
  'detachedTenantTransaction',
  'transaction',
  'client',
  'PrismaService',
  'db',
  'repo'
])
const isDatabaseName = (name: string): boolean => DATABASE_NAMES.has(name) || /^prisma/i.test(name)
const MARKER = 'EventContextNotNeeded'
const DELEGATED_MARKER = 'EventContextDelegated'

const touchesDatabase = (root: ts.Node): boolean => {
  const visit = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) && isDatabaseName(node.text)) ||
    ts.forEachChild(node, child => (visit(child) ? true : undefined)) === true
  return visit(root)
}

// The method itself (signature included) and every method of its class it calls through `this.`, followed to any depth: a helper, or a
// destructured multi-line signature, cannot hide a read from the marker. What is called on another object is for the reviewer.
const touchesDatabaseThroughClass = (method: ts.MethodDeclaration): boolean => {
  const owner = method.parent
  const methods = new Map<string, ts.MethodDeclaration>()
  if (ts.isClassLike(owner)) {
    for (const member of owner.members) {
      if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
        methods.set(member.name.text, member)
      }
    }
  }
  const seen = new Set<ts.MethodDeclaration>()
  const walk = (current: ts.MethodDeclaration): boolean => {
    if (seen.has(current)) return false
    seen.add(current)
    if (touchesDatabase(current)) return true
    const called: string[] = []
    const collect = (node: ts.Node): void => {
      if (
        ts.isPropertyAccessExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ThisKeyword
      ) {
        called.push(node.name.text)
      }
      ts.forEachChild(node, collect)
    }
    collect(current)
    return called.some(name => {
      const next = methods.get(name)
      return next !== undefined && walk(next)
    })
  }
  return walk(method)
}

const isDeclaredNotNeeded = (
  decorators: readonly ts.Decorator[],
  method: ts.MethodDeclaration
): boolean => {
  const marker = decorators.find(decorator => decoratorName(decorator) === MARKER)
  if (marker === undefined || !ts.isCallExpression(marker.expression)) return false
  const reason = marker.expression.arguments[0]
  const hasReason =
    reason !== undefined &&
    (ts.isStringLiteral(reason) || ts.isNoSubstitutionTemplateLiteral(reason)) &&
    reason.text.trim() !== ''
  return hasReason && method.body !== undefined && !touchesDatabaseThroughClass(method)
}

// The marker of delegation: a reason that is not empty, no read of a table by the handler itself (or by a method of its class that it calls), and
// a call, through `this.` and the methods of the class to any depth, to a method of an object the class HOLDS (a constructor parameter) whose class
// is found in the repository and has a method that opens a context. That the object opens the context for the step that reads is for the reviewer,
// who has the reason; the walk proves the object is not a logger, a queue or a collection.
type ClassIndex = ReadonlyMap<string, readonly ts.ClassLikeDeclaration[]>

// The classes of apps/ and libs/ by name, read once and only when a handler carries the marker
let CLASS_INDEX: ClassIndex | undefined
function collectClasses(
  file: string,
  text: string,
  found: Map<string, ts.ClassLikeDeclaration[]>
): void {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const visit = (node: ts.Node): void => {
    if (ts.isClassDeclaration(node) && node.name !== undefined) {
      found.set(node.name.text, [...(found.get(node.name.text) ?? []), node])
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
}
function repositoryClasses(): ClassIndex {
  if (CLASS_INDEX !== undefined) return CLASS_INDEX
  const found = new Map<string, ts.ClassLikeDeclaration[]>()
  for (const path of ['apps', 'libs'].flatMap(top => sourcesUnder(join(ROOT, top)))) {
    const text = readFileSync(path, 'utf8')
    if (text.includes('class ')) collectClasses(path, text, found)
  }
  CLASS_INDEX = found
  return found
}

// The type name of each member the class holds through its constructor (`private readonly effects: OrderShipmentEffects`)
const heldTypes = (owner: ts.ClassLikeDeclaration): Map<string, string> => {
  const held = new Map<string, string>()
  for (const member of owner.members) {
    if (!ts.isConstructorDeclaration(member)) continue
    for (const parameter of member.parameters) {
      if (
        ts.isIdentifier(parameter.name) &&
        parameter.type !== undefined &&
        ts.isTypeReferenceNode(parameter.type) &&
        ts.isIdentifier(parameter.type.typeName)
      ) {
        held.set(parameter.name.text, parameter.type.typeName.text)
      }
    }
  }
  return held
}

// Does the method NAMED so, of the class held (or of a class of the same name), open a context (see methodOpens)?
const heldMethodOpens = (typeName: string, methodName: string, classes: ClassIndex): boolean =>
  (classes.get(typeName) ?? []).some(declaration =>
    declaration.members.some(
      member =>
        ts.isMethodDeclaration(member) &&
        ts.isIdentifier(member.name) &&
        member.name.text === methodName &&
        methodOpens(member)
    )
  )

// The objects the handler calls a method of, through `this.` and the methods of its class to any depth: `this.effects.follow(` gives `effects`
const collaboratorsCalled = (
  method: ts.MethodDeclaration
): { holder: string; method: string }[] => {
  const owner = method.parent
  const methods = new Map<string, ts.MethodDeclaration>()
  if (ts.isClassLike(owner)) {
    for (const member of owner.members) {
      if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name)) {
        methods.set(member.name.text, member)
      }
    }
  }
  const seen = new Set<ts.MethodDeclaration>()
  const collaborators: { holder: string; method: string }[] = []
  const walk = (current: ts.MethodDeclaration): void => {
    if (seen.has(current) || current.body === undefined) return
    seen.add(current)
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const callee = node.expression.expression
        if (callee.kind === ts.SyntaxKind.ThisKeyword) {
          const next = methods.get(node.expression.name.text)
          if (next !== undefined) walk(next)
        } else if (
          ts.isPropertyAccessExpression(callee) &&
          callee.expression.kind === ts.SyntaxKind.ThisKeyword
        ) {
          collaborators.push({ holder: callee.name.text, method: node.expression.name.text })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(current.body)
  }
  walk(method)
  return collaborators
}

const isDeclaredDelegated = (
  decorators: readonly ts.Decorator[],
  method: ts.MethodDeclaration,
  classes: () => ClassIndex
): boolean => {
  const marker = decorators.find(decorator => decoratorName(decorator) === DELEGATED_MARKER)
  if (marker === undefined || !ts.isCallExpression(marker.expression)) return false
  const reason = marker.expression.arguments[0]
  const hasReason =
    reason !== undefined &&
    (ts.isStringLiteral(reason) || ts.isNoSubstitutionTemplateLiteral(reason)) &&
    reason.text.trim() !== ''
  if (!hasReason || method.body === undefined || touchesDatabaseThroughClass(method)) return false
  const owner = method.parent
  if (!ts.isClassLike(owner)) return false
  const held = heldTypes(owner)
  return collaboratorsCalled(method).some(call => {
    const type = held.get(call.holder)
    return type !== undefined && heldMethodOpens(type, call.method, classes())
  })
}

// The event a listener names: the text of the argument of @OnEvent(...)
const eventOf = (decorator: ts.Decorator, tree: ts.SourceFile): string =>
  ts.isCallExpression(decorator.expression)
    ? (decorator.expression.arguments[0]?.getText(tree) ?? '')
    : ''

// Every method of the file that carries @OnEvent: wrapped by a decorator under it, or by a context its body reaches
function handlersIn(
  file: string,
  source: string,
  classes: () => ClassIndex = repositoryClasses
): Handler[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const found: Handler[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isMethodDeclaration(node)) {
      const decorators = ts.getDecorators(node) ?? []
      const listeners = decorators.filter(decorator => decoratorName(decorator) === 'OnEvent')
      // One entry for each @OnEvent: a method that listens to several events counts once for each of them
      if (listeners.length > 0) {
        const wrapped =
          decorators.some(decorator => WRAPPERS.has(decoratorName(decorator) ?? '')) ||
          isDeclaredNotNeeded(decorators, node) ||
          isDeclaredDelegated(decorators, node, classes) ||
          methodOpens(node)
        for (const listener of listeners) {
          const { line } = tree.getLineAndCharacterOfPosition(listener.getStart(tree))
          found.push({ file, line: line + 1, event: eventOf(listener, tree), wrapped })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

const SKIPPED = new Set(['node_modules', 'generated', 'dist', '.next', '.nx', 'coverage'])

function sourcesUnder(directory: string): string[] {
  return readdirSync(directory).flatMap(name => {
    if (SKIPPED.has(name)) return []
    const path = join(directory, name)
    if (statSync(path).isDirectory()) return sourcesUnder(path)
    return name.endsWith('.ts') && !name.endsWith('.spec.ts') ? [path] : []
  })
}

const HANDLERS = ['apps', 'libs']
  .flatMap(top => sourcesUnder(join(ROOT, top)))
  .map(path => ({ path: path.slice(ROOT.length + 1), source: readFileSync(path, 'utf8') }))
  .filter(file => file.source.includes('@OnEvent('))
  .map(file => ({ file: file.path, handlers: handlersIn(file.path, file.source) }))
  .filter(file => file.handlers.length > 0)

const bareOf = (file: string): Handler[] =>
  (HANDLERS.find(entry => entry.file === file)?.handlers ?? []).filter(handler => !handler.wrapped)

describe('the listeners of domain events open the context of their event', () => {
  it('finds the listeners and their handlers (so the checks below are not empty)', () => {
    const files = HANDLERS.map(entry => entry.file)
    expect(files).toEqual(
      expect.arrayContaining([
        'apps/api/src/modules/notifications/notifications-events.listener.ts',
        'apps/api/src/modules/notifications/notifications-inbox.listener.ts'
      ])
    )
    expect(HANDLERS.flatMap(entry => entry.handlers).length).toBeGreaterThan(100)
  })

  it.each(HANDLERS.map(entry => entry.file))('%s: no handler without a declared context', file => {
    expect(bareOf(file).map(handler => `${handler.file}:${handler.line} ${handler.event}`)).toEqual(
      []
    )
  })

  it('reads the handlers from the syntax tree', () => {
    const source = [
      'class Effects {',
      '  async follow(p: P): Promise<void> { await this.context.inStore(p.storeId, async () => {}) }',
      '}',
      'class Weak {',
      '  async follow(p: P): Promise<void> { await this.inEventStore(p.storeId, async () => {}) }',
      '  private async inEventStore(id: string, work: () => Promise<void>): Promise<void> { await work() }',
      '}',
      'class Quiet {',
      '  info(p: P): void { console.log(p) }',
      '}',
      'class L {',
      '  constructor(private readonly effects: Effects, private readonly weak: Weak, private readonly logger: Quiet) {}',
      '  @OnEvent(Events.A)',
      '  async onA(p: P): Promise<void> {}',
      '  @OnEvent(',
      '    Events.B',
      '  )',
      '  @InEventStore()',
      '  async onB(p: P): Promise<void> {}',
      '  @OnEvent(Events.C)',
      '  // a comment between the decorators',
      '  @InEventOrganization()',
      '  async onC(p: P): Promise<void> {}',
      '  @OnEvent(Events.D)',
      '  async onD(p: P): Promise<void> {',
      '    await this.events.inOrganization(p.organizationId, async () => {})',
      '  }',
      '  @OnEvent(Events.E)',
      '  async onE(p: P): Promise<void> {',
      '    await this.other.follow(p)',
      '  }',
      '  @OnEvent(Events.F)',
      '  async onF(p: P): Promise<void> {',
      '    // this.events.inStore(p.storeId, work)',
      '    const note = "this.events.inStore("',
      '    await this.other.follow(note)',
      '  }',
      '  @OnEvent(Events.G)',
      '  async onG(p: P): Promise<void> {',
      '    if (false) {',
      '      await this.events.inStore(p.storeId, async () => {})',
      '    }',
      '  }',
      '  @OnEvent(Events.H)',
      '  async onH(p: P): Promise<void> {',
      '    if (true) {',
      '      await this.events.inStore(p.storeId, async () => {})',
      '    } else {',
      '      await this.other.follow(p)',
      '    }',
      '  }',
      '  @OnEvent(Events.I)',
      '  async onI(p: P): Promise<void> {',
      '    return',
      '    await this.events.inStore(p.storeId, async () => {})',
      '  }',
      '  @OnEvent(Events.J)',
      '  async onJ(p: P): Promise<void> {',
      '    const open = bare.inStore',
      '    await events.inStore',
      '      .call(open)',
      '  }',
      '  @OnEvent(Events.K)',
      "  @EventContextNotNeeded('only the socket')",
      '  async onK(p: P): Promise<void> { this.realtime.toStore(p.storeId) }',
      '  @OnEvent(Events.L)',
      '  @EventContextNotNeeded()',
      '  async onL(p: P): Promise<void> { this.realtime.toStore(p.storeId) }',
      '  @OnEvent(Events.M)',
      "  @EventContextNotNeeded('  ')",
      '  async onM(p: P): Promise<void> { this.realtime.toStore(p.storeId) }',
      '  @OnEvent(Events.N)',
      "  @EventContextNotNeeded('says it needs none')",
      '  async onN(p: P): Promise<void> { await this.prisma.client.order.findMany() }',
      '  @OnEvent(Events.O)',
      "  @EventContextNotNeeded('reads through a helper')",
      '  async onO(p: P): Promise<void> { await this.reader(p) }',
      '  @OnEvent(Events.P)',
      "  @EventContextNotNeeded('database name only in the signature')",
      '  async onP(',
      '    prisma: Db,',
      '    { storeId }: P',
      '  ): Promise<void> {',
      '    this.realtime.toStore(storeId)',
      '  }',
      '  @OnEvent(Events.S)',
      "  @EventContextNotNeeded('two hops to the read')",
      '  async onS(p: P): Promise<void> { await this.first(p) }',
      '  private async first(p: P): Promise<void> { await this.reader(p) }',
      '  @OnEvent(Events.Q)',
      "  @EventContextNotNeeded('a db property')",
      '  async onQ(p: P): Promise<void> { await this.db.message.findMany() }',
      '  @OnEvent(Events.R)',
      "  @EventContextNotNeeded('helper without a read')",
      '  async onR(p: P): Promise<void> { await this.publish(p) }',
      '  private async publish(p: P): Promise<void> { this.realtime.toStore(p.storeId) }',
      '  @OnEvent(Events.T)',
      "  @EventContextDelegated('the effects open the context for each step')",
      '  async onT(p: P): Promise<void> { await this.effects.follow(p) }',
      '  @OnEvent(Events.U)',
      '  @EventContextDelegated()',
      '  async onU(p: P): Promise<void> { await this.effects.follow(p) }',
      '  @OnEvent(Events.V)',
      "  @EventContextDelegated('delegates to nobody')",
      '  async onV(p: P): Promise<void> { this.count += 1 }',
      '  @OnEvent(Events.W)',
      "  @EventContextDelegated('and reads a table itself')",
      '  async onW(p: P): Promise<void> { await this.prisma.client.order.findMany(); await this.effects.follow(p) }',
      '  @OnEvent(Events.X)',
      "  @EventContextDelegated('through a helper of the class')",
      '  async onX(p: P): Promise<void> { await this.hand(p) }',
      '  private async hand(p: P): Promise<void> { await this.effects.follow(p) }',
      '  @OnEvent(Events.LG)',
      "  @EventContextDelegated('hands it to the logger')",
      '  async onLg(p: P): Promise<void> { this.logger.info(p) }',
      '  @OnEvent(Events.HP)',
      "  @EventContextDelegated('two helpers deep')",
      '  async onHp(p: P): Promise<void> { await this.one(p) }',
      '  private async one(p: P): Promise<void> { await this.two(p) }',
      '  private async two(p: P): Promise<void> { await this.effects.follow(p) }',
      '  @OnEvent(Events.WK)',
      "  @EventContextDelegated('the helper of the held object only runs the work')",
      '  async onWk(p: P): Promise<void> { await this.weak.follow(p) }',
      '  @OnEvent(Events.UH)',
      "  @EventContextDelegated('an object the class does not hold')",
      '  async onUh(p: P): Promise<void> { await this.unheld.follow(p) }',
      '  @OnEvent(Events.SP)',
      "  @EventContextDelegated('   ')",
      '  async onSp(p: P): Promise<void> { await this.effects.follow(p) }',
      '  @OnEvent(Events.NM)',
      "  @EventContextDelegated('a method of the held object that does not exist')",
      '  async onNm(p: P): Promise<void> { await this.effects.gone(p) }',
      '  @OnEvent(Events.HN)',
      '  async onHn(p: P): Promise<void> { await this.inStore(p.storeId, async () => {}) }',
      '  private async inStore(id: string, work: () => Promise<void>): Promise<void> { await work() }',
      '  @OnEvent(Events.Y)',
      '  async onY(p: P): Promise<void> { await this.opens(p) }',
      '  private async opens(p: P): Promise<void> { await this.events.inStore(p.storeId, async () => {}) }',
      '  @OnEvent(Events.Z)',
      '  async onZ(p: P): Promise<void> { await this.noOpen(p) }',
      '  private async noOpen(p: P): Promise<void> { await this.other.follow(p) }',
      '  private async reader(p: P): Promise<void> { await this.prisma.tenantTransaction(ctx, () => work(p)) }',
      '  // inStore( in a later method does not count for these',
      '  async later(): Promise<void> {',
      '    await this.events.inStore(id, async () => {})',
      '  }',
      '}'
    ].join('\n')
    const sampleClasses = new Map<string, ts.ClassLikeDeclaration[]>()
    collectClasses('sample.ts', source, sampleClasses)
    expect(
      handlersIn('sample.ts', source, () => sampleClasses).map(
        handler => `${handler.event}:${handler.wrapped}`
      )
    ).toEqual([
      'Events.A:false',
      'Events.B:true',
      'Events.C:true',
      'Events.D:true',
      'Events.E:false',
      'Events.F:false',
      'Events.G:false',
      'Events.H:true',
      'Events.I:false',
      'Events.J:false',
      'Events.K:true',
      'Events.L:false',
      'Events.M:false',
      'Events.N:false',
      'Events.O:false',
      'Events.P:false',
      'Events.S:false',
      'Events.Q:false',
      'Events.R:true',
      'Events.T:true',
      'Events.U:false',
      'Events.V:false',
      'Events.W:false',
      'Events.X:true',
      'Events.LG:false',
      'Events.HP:true',
      'Events.WK:false',
      'Events.UH:false',
      'Events.SP:false',
      'Events.NM:false',
      'Events.HN:false',
      'Events.Y:true',
      'Events.Z:false'
    ])
  })

  // The two marked handlers of realtime-events that evict sockets (onStatusChanged, onAssigned) read the conversation through
  // SocketAccessService.visibleAmong, on another object, which the marker check cannot follow. Their reason is only true while that read
  // opens a context of its own that also works inside an open one (a plain tenantTransaction throws there, and mayStay turns the throw
  // into "evict the socket").
  it('keeps the read of the socket eviction in a detached context of its own', () => {
    const file = 'apps/api/src/modules/realtime/socket-access.service.ts'
    const source = readFileSync(join(ROOT, file), 'utf8')
    const visible = source.slice(source.indexOf('async visibleAmong('))
    const body = visible.slice(0, visible.indexOf('\n  }\n'))
    expect(body).toContain('this.prisma.detachedTenantTransaction(')
    expect(body).not.toMatch(/this\.prisma\.tenantTransaction\(/)
  })

  // The eleven handlers of finance-posting carry `@EventContextNotNeeded` because the only read they make is the organization of a store,
  // from `stores` (no row policy), through StoreOrganizations. The reason is only true while that class touches no other table.
  it('keeps StoreOrganizations to a single read of stores', () => {
    const file = 'apps/api/src/modules/finance/store-organizations.service.ts'
    const source = readFileSync(join(ROOT, file), 'utf8')
    const reads = [...source.matchAll(/this\.prisma\.client\.(\w+)\./g)].map(match => match[1])
    expect(reads).toEqual(['store'])
    expect(source).not.toMatch(/\$queryRaw|\$executeRaw|\.\$transaction|tenantTransaction/)
  })
})
