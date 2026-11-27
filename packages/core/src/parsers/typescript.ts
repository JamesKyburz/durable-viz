/**
 * TypeScript/JavaScript parser for durable function handlers.
 *
 * Uses ts-morph to find durable primitives and build a WorkflowGraph.
 * Follows function references: if the handler calls a helper function
 * that receives the DurableContext and contains durable calls, those calls
 * are inlined at the call site in the graph. Helpers are followed across
 * imports, re-exports, and tsconfig `paths` aliases.
 */

import {
  SyntaxKind,
  type CallExpression,
  Node,
  type Block,
  type IfStatement,
  type ForStatement,
  type ForOfStatement,
  type ForInStatement,
  type WhileStatement,
  type DoStatement,
  type SourceFile,
  type ArrowFunction,
  type FunctionExpression,
} from 'ts-morph'
import type { WorkflowNode, WorkflowBranch, WorkflowGraph } from '../graph.js'
import { buildEdges, loopLabel } from '../graph.js'
import type { Parser, ParseOptions } from '../parser.js'
import { detectTypeScriptOtel } from '../otel.js'
import { createProject, isFunctionLike, MAX_INLINE_DEPTH, Resolver, type FunctionLike } from './typescript-resolve.js'

// ---------------------------------------------------------------------------
// ID generation (reset per parse call)
// ---------------------------------------------------------------------------

let nodeCounter = 0

function nextId(prefix: string): string {
  return `${prefix}_${++nodeCounter}`
}

function resetIds(): void {
  nodeCounter = 0
}

/** Cross-file resolver for the file being parsed (set per parse call). */
let resolver: Resolver | undefined

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

/**
 * Extract a string label from a call argument. Resolves constants, enums,
 * const objects, and helper parameters to their static value, then falls back
 * to the source text of property access, identifiers, and function calls.
 */
function getStringArg(call: CallExpression, index: number): string | undefined {
  const arg = call.getArguments()[index]
  if (!arg) return undefined
  const resolved = resolver?.resolveText(arg, '?')
  if (resolved !== undefined) return resolved
  const kind = arg.getKind()
  if (kind === SyntaxKind.StringLiteral) {
    return arg.getText().replace(/^['"]|['"]$/g, '')
  }
  if (arg.getKind() === SyntaxKind.NoSubstitutionTemplateLiteral) {
    return arg.getText().replace(/^`|`$/g, '')
  }
  if (kind === SyntaxKind.TemplateExpression) {
    return arg.getText().replace(/^`|`$/g, '').replace(/\$\{[^}]*\}/g, '?')
  }
  if (kind === SyntaxKind.CallExpression) {
    const callee = arg.asKind(SyntaxKind.CallExpression)?.getExpression()
    if (callee) return callee.getText()
  }
  if (kind === SyntaxKind.PropertyAccessExpression || kind === SyntaxKind.Identifier) {
    return arg.getText()
  }
  return undefined
}

/**
 * Check if a call expression targets <obj>.<method>() where obj
 * is any of the known context parameter names.
 */
function isDurableCall(node: Node, method: string, contextNames: Set<string>): boolean {
  if (node.getKind() !== SyntaxKind.CallExpression) return false
  const call = node as CallExpression
  const expr = call.getExpression()
  if (expr.getKind() === SyntaxKind.PropertyAccessExpression) {
    const text = expr.getText()
    for (const name of contextNames) {
      if (text === `${name}.${method}`) return true
    }
  }
  return false
}

/** Check if a call is <contextName>.promise.<method>(). */
function isPromiseCall(node: Node, method: string, contextNames: Set<string>): boolean {
  if (node.getKind() !== SyntaxKind.CallExpression) return false
  const call = node as CallExpression
  const expr = call.getExpression()
  if (expr.getKind() === SyntaxKind.PropertyAccessExpression) {
    const text = expr.getText()
    for (const name of contextNames) {
      if (text === `${name}.promise.${method}`) return true
    }
  }
  return false
}

/** Check if a call is withRetry(context, ...) — a top-level helper. */
function isWithRetryCall(node: Node, contextNames: Set<string>): boolean {
  if (node.getKind() !== SyntaxKind.CallExpression) return false
  const call = node as CallExpression
  const expr = call.getExpression()
  if (expr.getText() !== 'withRetry') return false
  const firstArg = call.getArguments()[0]
  if (!firstArg) return false
  return contextNames.has(firstArg.getText())
}

/** Extract retry strategy info from options argument. */
function getRetryStrategy(call: CallExpression): string | undefined {
  const args = call.getArguments()
  const lastArg = args[args.length - 1]
  if (!lastArg) return undefined
  const text = lastArg.getText()
  const match = text.match(/retryStrategy\s*:\s*(\w+)/)
  return match?.[1]
}

/** Extract timeout info from options argument. */
function getTimeoutInfo(call: CallExpression): string | undefined {
  const args = call.getArguments()
  for (const arg of args) {
    const text = arg.getText()
    const match = text.match(/timeout\s*:\s*\{([^}]+)\}/)
    if (match) return match[1].trim()
  }
  return undefined
}

/** Extract a property value from an object literal argument by property name. */
function getConfigProp(call: CallExpression, propName: string): string | undefined {
  const lastArg = call.getArguments()[call.getArguments().length - 1]
  if (!lastArg) return undefined
  const match = lastArg.getText().match(new RegExp(`${propName}\\s*:\\s*([^,\\n}]+)`))
  return match?.[1]?.trim().replace(/['"]/g, '')
}

/** Extract nesting type from a config object. Detects both `nestingType: NestingType.FLAT` and `isVirtual: true`. */
function getNestingType(call: CallExpression): string | undefined {
  const lastArg = call.getArguments()[call.getArguments().length - 1]
  if (!lastArg) return undefined
  const text = lastArg.getText()
  if (text.includes('NestingType.FLAT') || text.includes('nestingType\\s*:\\s*[\'"]FLAT[\'"]') || text.match(/nestingType\s*:\s*['"]FLAT['"]/)) return 'FLAT'
  if (text.match(/isVirtual\s*:\s*true/)) return 'FLAT'
  if (text.includes('virtualContext') && text.match(/virtualContext\s*:\s*true/)) return 'FLAT'
  return undefined
}

/** Extract completion config from a config object. */
function getCompletionConfig(call: CallExpression): string | undefined {
  const lastArg = call.getArguments()[call.getArguments().length - 1]
  if (!lastArg) return undefined
  const text = lastArg.getText()
  const methodMatch = text.match(/CompletionConfig\.(\w+)\(/)
  if (methodMatch) return methodMatch[1].replace(/([A-Z])/g, ' $1').toLowerCase().trim()
  const propMatch = text.match(/completionConfig\s*:\s*\{[^}]*?\}/)
  if (propMatch) return propMatch[0].replace(/\s+/g, ' ')
  return undefined
}

/** Extract maxConcurrency from a config object. */
function getMaxConcurrency(call: CallExpression): number | undefined {
  const lastArg = call.getArguments()[call.getArguments().length - 1]
  if (!lastArg) return undefined
  const match = lastArg.getText().match(/maxConcurrency\s*:\s*(\d+)/)
  return match ? Number(match[1]) : undefined
}

/** Get 1-based source line number for an AST node. */
function lineOf(node: Node): number {
  return resolver ? resolver.lineOf(node) : node.getStartLineNumber()
}

/** Mark all descendant call expressions as consumed. */
function markDescendants(call: CallExpression, consumed: Set<number>): void {
  for (const desc of call.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    consumed.add(desc.getStart())
  }
}

/** Get child statements from a block or single statement. */
function getChildStatements(node: Node): Node[] {
  if (node.getKind() === SyntaxKind.Block) {
    return (node as Block).getStatements()
  }
  return [node]
}

// ---------------------------------------------------------------------------
// Loop helpers
// ---------------------------------------------------------------------------

type LoopStatement = ForStatement | ForOfStatement | ForInStatement | WhileStatement | DoStatement

const LOOP_KINDS = new Set<SyntaxKind>([
  SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.ForInStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
])

/** Count iterations for `for (let i = 0; i < 3; i++)` style loops with literal bounds. */
function getForIterations(loop: ForStatement): number | undefined {
  const init = loop.getInitializer()?.getText().match(/^(?:let|var)\s+(\w+)\s*=\s*(\d+)$/)
  const condition = loop.getCondition()?.getText().match(/^(\w+)\s*(<=|<)\s*(\d+)$/)
  const increment = loop.getIncrementor()?.getText().match(/^(?:(\w+)\+\+|\+\+(\w+)|(\w+)\s*\+=\s*1)$/)
  if (!init || !condition || !increment) return undefined
  const variable = init[1]
  if (condition[1] !== variable || ![increment[1], increment[2], increment[3]].includes(variable)) return undefined
  const count = Number(condition[3]) - Number(init[2]) + (condition[2] === '<=' ? 1 : 0)
  return count > 0 ? count : undefined
}

/** Describe a loop statement: its header text, iteration count, and the expression evaluated once before it starts. */
function describeLoop(loop: LoopStatement): { header: string; iterations?: number; iterable?: Node } {
  switch (loop.getKind()) {
    case SyntaxKind.ForStatement: {
      const forLoop = loop as ForStatement
      const header = [forLoop.getInitializer()?.getText(), forLoop.getCondition()?.getText(), forLoop.getIncrementor()?.getText()]
        .map((part) => part ?? '')
        .join('; ')
      return { header, iterations: getForIterations(forLoop) }
    }
    case SyntaxKind.ForOfStatement: {
      const forOf = loop as ForOfStatement
      const iterable = forOf.getExpression()
      const array = iterable.asKind(SyntaxKind.ArrayLiteralExpression)
      return {
        header: `${forOf.isAwaited() ? 'await ' : ''}${forOf.getInitializer().getText()} of ${iterable.getText()}`,
        iterations: array ? array.getElements().length || undefined : undefined,
        iterable,
      }
    }
    case SyntaxKind.ForInStatement: {
      const forIn = loop as ForInStatement
      return { header: `${forIn.getInitializer().getText()} in ${forIn.getExpression().getText()}`, iterable: forIn.getExpression() }
    }
    case SyntaxKind.WhileStatement:
      return { header: (loop as WhileStatement).getExpression().getText() }
    default:
      return { header: (loop as DoStatement).getExpression().getText() }
  }
}

// ---------------------------------------------------------------------------
// Function-reference resolution
// ---------------------------------------------------------------------------

/** Statements of a function body; an expression body is one statement. */
function bodyStatements(fn: FunctionLike): Node[] {
  const body = fn.getBody()
  if (!body) return []
  return Node.isBlock(body) ? body.getStatements() : [body]
}

/** Properties of an object-literal argument whose value is a context name, e.g. `context` in `{ context: ctx }`. */
function contextPropertiesOf(arg: Node | undefined, contextNames: Set<string>): string[] {
  if (!arg || !Node.isObjectLiteralExpression(arg)) return []
  const names: string[] = []
  for (const property of arg.getProperties()) {
    if (Node.isShorthandPropertyAssignment(property)) {
      if (contextNames.has(property.getName())) names.push(property.getName())
    } else if (Node.isPropertyAssignment(property)) {
      const value = property.getInitializer()?.getText()
      if (value && contextNames.has(value)) names.push(property.getName())
    }
  }
  return names
}

/**
 * Names that refer to the DurableContext inside a helper: parameters typed
 * `DurableContext`, parameters the call site passes a context to, and
 * destructured or dotted properties that carry one.
 */
function helperContextNames(fn: FunctionLike, call: CallExpression, contextNames: Set<string>): Set<string> {
  const names = new Set<string>()
  const args = call.getArguments()
  fn.getParameters().forEach((param, index) => {
    const arg = args[index]
    const nameNode = param.getNameNode()
    const typeNode = param.getTypeNode()
    if (Node.isIdentifier(nameNode)) {
      if ((typeNode?.getText() ?? '').includes('DurableContext') || (arg && contextNames.has(arg.getText()))) {
        names.add(nameNode.getText())
      }
      for (const property of contextPropertiesOf(arg, contextNames)) names.add(`${nameNode.getText()}.${property}`)
      return
    }
    if (!Node.isObjectBindingPattern(nameNode)) return
    const carried = new Set(contextPropertiesOf(arg, contextNames))
    for (const element of nameNode.getElements()) {
      const property = element.getPropertyNameNode()?.getText() ?? element.getName()
      const memberType = typeNode && Node.isTypeLiteral(typeNode)
        ? typeNode.getProperty(property)?.getTypeNode()?.getText() ?? ''
        : ''
      if (carried.has(property) || memberType.includes('DurableContext')) names.add(element.getName())
    }
  })
  return names
}

/** Resolve a function passed as a call argument (inline or by reference), searching from the last argument. */
function resolveFunctionArg(call: CallExpression): FunctionLike | undefined {
  for (const arg of [...call.getArguments()].reverse()) {
    if (isFunctionLike(arg)) return arg
    if (Node.isIdentifier(arg) || Node.isPropertyAccessExpression(arg)) {
      const fn = resolver?.resolveFunction(arg)
      if (fn) return fn
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// MicroVM extension detection
// ---------------------------------------------------------------------------

interface MicrovmInfo {
  microvmNames: Set<string>
  sessionNames: Set<string>
  handlers: Map<string, FunctionLike>
}

/** Collect the local names for imported MicroVM operations and named handlers. */
function collectMicrovmInfo(sourceFile: SourceFile): MicrovmInfo {
  const microvmNames = new Set<string>()
  const sessionNames = new Set<string>()

  for (const imp of sourceFile.getImportDeclarations()) {
    if (!/\/compute\/microvm$/.test(imp.getModuleSpecifierValue())) continue
    for (const named of imp.getNamedImports()) {
      const original = named.getName()
      const local = named.getAliasNode()?.getText() ?? original
      if (original === 'microvm') microvmNames.add(local)
      if (original === 'microvmSession') sessionNames.add(local)
    }
  }

  const handlers = new Map<string, FunctionLike>()
  for (const fn of sourceFile.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
    const name = fn.getName()
    if (name) handlers.set(name, fn)
  }
  for (const varDecl of sourceFile.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const init = varDecl.getInitializer()
    if (!init) continue
    if (init.getKind() === SyntaxKind.ArrowFunction) {
      handlers.set(varDecl.getName(), init as ArrowFunction)
    } else if (init.getKind() === SyntaxKind.FunctionExpression) {
      handlers.set(varDecl.getName(), init as FunctionExpression)
    }
  }

  return { microvmNames, sessionNames, handlers }
}

/** Check for a call to one of the imported MicroVM functions. */
function isMicrovmFunctionCall(call: CallExpression, names: Set<string>): boolean {
  const expr = call.getExpression()
  return expr.getKind() === SyntaxKind.Identifier && names.has(expr.getText())
}

/** Check for a `vm.invoke(...)` call on a MicroVM session handle. */
function isMicrovmJobCall(call: CallExpression, handles: Set<string>): boolean {
  const expr = call.getExpression()
  if (expr.getKind() !== SyntaxKind.PropertyAccessExpression) return false
  const text = expr.getText()
  const dot = text.lastIndexOf('.')
  if (dot < 0 || text.slice(dot + 1) !== 'invoke') return false
  return handles.has(text.slice(0, dot))
}

/** Resolve a MicroVM session handler argument to a function-like node. */
function resolveMicrovmHandler(call: CallExpression, microvm: MicrovmInfo): FunctionLike | undefined {
  const args = call.getArguments()
  const arg = args[args.length - 1]
  if (!arg) return undefined
  if (arg.getKind() === SyntaxKind.ArrowFunction || arg.getKind() === SyntaxKind.FunctionExpression) {
    return arg as FunctionLike
  }
  if (arg.getKind() === SyntaxKind.Identifier) {
    return microvm.handlers.get(arg.getText())
  }
  return undefined
}

/** Extract the user-written operations inside a MicroVM session handler. */
function extractMicrovmHandlerNodes(
  handler: FunctionLike,
  sourceFile: SourceFile,
  microvm: MicrovmInfo,
): WorkflowNode[] {
  const body = handler.getBody()
  if (!body || body.getKind() !== SyntaxKind.Block) return []

  const params = handler.getParameters()
  const vmParam = params[0]?.getName()
  const contextParam = params[1]?.getName()
  const contextNames = new Set<string>()
  const handles = new Set<string>()
  if (contextParam) contextNames.add(contextParam)
  if (vmParam) handles.add(vmParam)

  return extractFromBlock(
    (body as Block).getStatements(),
    contextNames,
    new Set(),
    sourceFile,
    microvm,
    handles,
  )
}

// ---------------------------------------------------------------------------
// Registry resolution for dynamic parallel branches
// ---------------------------------------------------------------------------

/**
 * Try to resolve the keys of a registry object used inside a .map() callback.
 *
 * Looks for patterns like `REGISTRY[item.prop]` where REGISTRY is a
 * module-scope object literal, and returns its keys.
 */
function resolveRegistryKeys(mapArg: Node, sourceFile: SourceFile): string[] {
  // Find element access expressions like REGISTRY[spec.name]
  const elementAccesses = mapArg.getDescendantsOfKind(SyntaxKind.ElementAccessExpression)

  for (const access of elementAccesses) {
    const objName = access.getExpression().getText()
    // Skip if it's a complex expression (only want simple identifiers like SPECIALISTS)
    if (objName.includes('.') || objName.includes('(')) continue

    // Try to find a module-scope variable declaration with this name
    const varDecl = sourceFile.getVariableDeclaration(objName)
    if (!varDecl) continue

    const init = varDecl.getInitializer()
    if (!init) continue

    // Check if it's an object literal
    if (init.getKind() === SyntaxKind.ObjectLiteralExpression) {
      const objLiteral = init.asKind(SyntaxKind.ObjectLiteralExpression)
      if (!objLiteral) continue

      const keys: string[] = []
      for (const prop of objLiteral.getProperties()) {
        if (prop.getKind() === SyntaxKind.PropertyAssignment) {
          const propName = prop.asKind(SyntaxKind.PropertyAssignment)?.getName()
          if (propName) keys.push(propName.replace(/^['"]|['"]$/g, ''))
        }
      }
      if (keys.length > 0) return keys
    }
  }

  return []
}

/** Parse operations inside a child-context or with-retry function body. */
function extractNestedFunctionNodes(
  call: CallExpression,
  sourceFile: SourceFile,
  microvm: MicrovmInfo,
  microvmHandles: Set<string>,
): WorkflowNode[] {
  const fn = resolveFunctionArg(call)
  if (!fn) return []

  const body = fn.getBody()
  if (!body || body.getKind() !== SyntaxKind.Block) return []

  const childContextNames = new Set<string>()
  const params = fn.getParameters()
  for (const param of params) {
    const typeText = param.getTypeNode()?.getText() ?? ''
    if (typeText.includes('DurableContext')) childContextNames.add(param.getName())
  }
  if (childContextNames.size === 0 && params.length > 0) {
    childContextNames.add(params[0].getName())
  }
  if (childContextNames.size === 0) return []

  return extractFromBlock(
    (body as Block).getStatements(),
    childContextNames,
    new Set(),
    sourceFile,
    microvm,
    microvmHandles,
  )
}

// ---------------------------------------------------------------------------
// Parallel branch extraction
// ---------------------------------------------------------------------------

function extractParallelBranches(
  call: CallExpression,
  contextNames: Set<string>,
  sourceFile: SourceFile,
  microvm: MicrovmInfo,
  microvmHandles: Set<string>,
): WorkflowBranch[] {
  const branches: WorkflowBranch[] = []
  const secondArg = call.getArguments()[1]
  if (!secondArg) return branches

  const text = secondArg.getText()

  // Pattern: .map() — dynamic branches
  if (text.includes('.map(')) {
    const invokeCalls = secondArg.getDescendantsOfKind(SyntaxKind.CallExpression)
      .filter((c) => {
        const expr = c.getExpression().getText()
        return expr.endsWith('.invoke')
      })

    if (invokeCalls.length > 0) {
      // Try to resolve the registry object that the .map() iterates over.
      // Pattern: REGISTRY[item.key] inside the .map() callback, where
      // REGISTRY is a module-scope object with known keys.
      const registryKeys = resolveRegistryKeys(secondArg, secondArg.getSourceFile())

      if (registryKeys.length > 0) {
        // We know all possible branches — enumerate them
        for (const key of registryKeys) {
          branches.push({
            name: key,
            dynamic: true,
            nodes: [{
              id: nextId('invoke'),
              kind: 'invoke',
              label: key,
            }],
          })
        }
      } else {
        // Fallback: single representative branch
        const seen = new Set<string>()
        for (const invokeCall of invokeCalls) {
          const stepName = getStringArg(invokeCall, 0)
          const functionRef = getStringArg(invokeCall, 1) ?? invokeCall.getArguments()[1]?.getText()
          const key = `${stepName}:${functionRef}`
          if (seen.has(key)) continue
          seen.add(key)
          branches.push({
            name: stepName ?? 'specialist',
            dynamic: true,
            nodes: [{
              id: nextId('invoke'),
              kind: 'invoke',
              label: stepName ?? 'invoke',
              target: functionRef,
            }],
          })
        }
      }
    }

    const stepCalls = secondArg.getDescendantsOfKind(SyntaxKind.CallExpression)
      .filter((c) => {
        const expr = c.getExpression().getText()
        return expr.endsWith('.step')
      })

    if (stepCalls.length > 0 && invokeCalls.length === 0) {
      for (const stepCall of stepCalls) {
        const stepName = getStringArg(stepCall, 0)
        branches.push({
          name: stepName ?? 'step',
          dynamic: true,
          nodes: [{
            id: nextId('step'),
            kind: 'step',
            label: stepName ?? 'step',
          }],
        })
      }
    }

    return branches
  }

  // Pattern: static array of branch objects
  const arrayLiteral = secondArg.getKind() === SyntaxKind.ArrayLiteralExpression
    ? secondArg
    : secondArg.getFirstDescendantByKind(SyntaxKind.ArrayLiteralExpression)

  if (arrayLiteral) {
    const elements = arrayLiteral.asKind(SyntaxKind.ArrayLiteralExpression)?.getElements() ?? []
    for (const element of elements) {
      const nameMatch = element.getText().match(/name\s*:\s*['"]([^'"]+)['"]/)
      const branchName = nameMatch?.[1] ?? 'branch'
      const branchNodes: WorkflowNode[] = []

      const invokeCalls = element.getDescendantsOfKind(SyntaxKind.CallExpression)
        .filter((c) => c.getExpression().getText().endsWith('.invoke'))

      for (const invokeCall of invokeCalls) {
        const invStepName = getStringArg(invokeCall, 0)
        const functionRef = getStringArg(invokeCall, 1) ?? invokeCall.getArguments()[1]?.getText()
        branchNodes.push({
          id: nextId('invoke'),
          kind: 'invoke',
          label: invStepName ?? branchName,
          target: functionRef,
        })
      }

      const stepCalls = element.getDescendantsOfKind(SyntaxKind.CallExpression)
        .filter((c) => c.getExpression().getText().endsWith('.step'))

      for (const stepCall of stepCalls) {
        const stepName = getStringArg(stepCall, 0)
        branchNodes.push({
          id: nextId('step'),
          kind: 'step',
          label: stepName ?? 'step',
          retryStrategy: getRetryStrategy(stepCall),
        })
      }

      if (branchNodes.length === 0) {
        branchNodes.push({
          id: nextId('branch'),
          kind: 'step',
          label: branchName,
        })
      }

      branches.push({ name: branchName, dynamic: false, nodes: branchNodes })
    }
  }

  if (branches.length === 0) {
    // A map callback often carries the work directly, including a `microvm`
    // call. Parse it as one dynamic branch when no other branch shape matched.
    const fn = resolveFunctionArg(call)
    if (fn) {
      const body = fn.getBody()
      if (body) {
        const statements = bodyStatements(fn)
        const childContextNames = new Set(contextNames)
        const params = fn.getParameters()
        let typed = false
        for (const param of params) {
          const typeText = param.getTypeNode()?.getText() ?? ''
          if (typeText.includes('DurableContext')) {
            childContextNames.add(param.getName())
            typed = true
          }
        }
        // The SDK passes the child context as the callback's first argument
        if (!typed && params.length > 0) {
          childContextNames.add(params[0].getName())
        }
        const nodes = extractFromBlock(
          statements,
          childContextNames,
          new Set(),
          sourceFile,
          microvm,
          microvmHandles,
        )
        if (nodes.length > 0) {
          branches.push({
            name: nodes.find((n) => n.kind === 'microvm')?.label ?? 'each item',
            dynamic: true,
            nodes,
          })
        }
      }
    }
  }

  return branches
}

// ---------------------------------------------------------------------------
// Core extraction logic
// ---------------------------------------------------------------------------

/**
 * Walk statements and extract durable primitives in order.
 *
 * @param statements - AST statements to scan
 * @param contextNames - parameter names that refer to the DurableContext
 * @param visited - helpers being inlined, to stop recursion
 * @param sourceFile - the source file (for resolving registry objects)
 * @param microvm - imported MicroVM operations and named handlers
 * @param microvmHandles - MicroVM session handle names in scope
 */
function extractFromBlock(
  statements: Node[],
  contextNames: Set<string>,
  visited: Set<Node>,
  sourceFile: SourceFile,
  microvm: MicrovmInfo,
  microvmHandles: Set<string>,
): WorkflowNode[] {
  const nodes: WorkflowNode[] = []

  for (const stmt of statements) {
    // Walk the blocks of try/catch/finally and bare blocks as statements
    if (Node.isTryStatement(stmt) || Node.isBlock(stmt)) {
      const blocks = Node.isTryStatement(stmt)
        ? [stmt.getTryBlock(), stmt.getCatchClause()?.getBlock(), stmt.getFinallyBlock()]
        : [stmt]
      for (const block of blocks) {
        if (block) nodes.push(...extractFromBlock(block.getStatements(), contextNames, visited, sourceFile, microvm, microvmHandles))
      }
      continue
    }

    // Check for if-statements that wrap durable calls
    if (stmt.getKind() === SyntaxKind.IfStatement) {
      const ifStmt = stmt as IfStatement
      const thenBlock = ifStmt.getThenStatement()
      const conditionText = ifStmt.getExpression().getText()

      const thenNodes = extractFromBlock(
        getChildStatements(thenBlock),
        contextNames,
        visited,
        sourceFile,
        microvm,
        microvmHandles,
      )

      if (thenNodes.length > 0) {
        // Check if the then-block ends with a return statement
        const thenStatements = getChildStatements(thenBlock)
        const lastStmt = thenStatements[thenStatements.length - 1]
        const thenReturns = lastStmt?.getKind() === SyntaxKind.ReturnStatement

        nodes.push({
          id: nextId('cond'),
          kind: 'condition',
          label: conditionText,
          condition: conditionText,
          thenCount: thenNodes.length,
          thenReturns,
          sourceLine: lineOf(ifStmt),
        })
        nodes.push(...thenNodes)
        continue
      }
    }

    // Loops that wrap durable calls become a loop node followed by the body
    if (LOOP_KINDS.has(stmt.getKind())) {
      const loop = stmt as LoopStatement
      const { header, iterations, iterable } = describeLoop(loop)

      const bodyNodes = extractFromBlock(
        getChildStatements(loop.getStatement()),
        contextNames,
        visited,
        sourceFile,
        microvm,
        microvmHandles,
      )

      if (bodyNodes.length > 0) {
        // A durable call in the iterable (for await ... of await ctx.step(...)) runs once, before the loop
        if (iterable) {
          nodes.push(...extractFromBlock([iterable], contextNames, visited, sourceFile, microvm, microvmHandles))
        }
        nodes.push({
          id: nextId('loop'),
          kind: 'loop',
          label: loopLabel(header, iterations),
          loopHeader: header,
          bodyCount: bodyNodes.length,
          iterations,
          sourceLine: lineOf(loop),
        })
        nodes.push(...bodyNodes)
        continue
      }
    }

    // Find all call expressions in this statement
    const calls = [
      ...(stmt.getKind() === SyntaxKind.CallExpression ? [stmt as CallExpression] : []),
      ...stmt.getDescendantsOfKind(SyntaxKind.CallExpression),
    ]
    const consumed = new Set<number>()

    for (const call of calls) {
      if (consumed.has(call.getStart())) continue

      // --- Durable primitives ---

      if (isDurableCall(call, 'step', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        const semantics = getConfigProp(call, 'semantics')
        nodes.push({
          id: nextId('step'),
          kind: 'step',
          label: name ?? 'step',
          retryStrategy: getRetryStrategy(call),
          stepSemantics: semantics?.includes('AtMostOnce') ? 'AtMostOncePerRetry' : undefined,
          subType: getConfigProp(call, 'subType'),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'parallel', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        const branches = extractParallelBranches(call, contextNames, sourceFile, microvm, microvmHandles)
        nodes.push({
          id: nextId('parallel'),
          kind: 'parallel',
          label: name ?? 'parallel',
          branches,
          nestingType: getNestingType(call),
          completionConfig: getCompletionConfig(call),
          maxConcurrency: getMaxConcurrency(call),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'waitForCallback', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        nodes.push({
          id: nextId('callback'),
          kind: 'waitForCallback',
          label: name ?? 'waitForCallback',
          timeout: getTimeoutInfo(call),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'wait', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        const hasDuration = call.getArguments()[0]?.getKind() === SyntaxKind.ObjectLiteralExpression
        const durationArg = hasDuration ? call.getArguments()[0] : call.getArguments()[1]
        nodes.push({
          id: nextId('wait'),
          kind: 'wait',
          label: name && !hasDuration ? `wait: ${name}` : 'wait',
          timeout: durationArg?.getText(),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'waitForCondition', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        nodes.push({
          id: nextId('waitcond'),
          kind: 'waitForCondition',
          label: name ?? 'waitForCondition',
          timeout: getTimeoutInfo(call),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'createCallback', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        nodes.push({
          id: nextId('createcb'),
          kind: 'createCallback',
          label: name ?? 'createCallback',
          timeout: getTimeoutInfo(call),
          subType: getConfigProp(call, 'subType'),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'runInChildContext', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        nodes.push({
          id: nextId('child'),
          kind: 'runInChildContext',
          label: name ?? 'childContext',
          nestingType: getNestingType(call),
          subType: getConfigProp(call, 'subType'),
          sourceLine: lineOf(call),
          children: extractNestedFunctionNodes(call, sourceFile, microvm, microvmHandles),
        })
      } else if (isDurableCall(call, 'map', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        const branches = extractParallelBranches(call, contextNames, sourceFile, microvm, microvmHandles)
        nodes.push({
          id: nextId('map'),
          kind: 'map',
          label: name ?? 'map',
          branches,
          nestingType: getNestingType(call),
          completionConfig: getCompletionConfig(call),
          maxConcurrency: getMaxConcurrency(call),
          sourceLine: lineOf(call),
        })
      } else if (isDurableCall(call, 'invoke', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        const functionRef = getStringArg(call, 1) ?? call.getArguments()[1]?.getText()
        const tenantId = getConfigProp(call, 'tenantId')
        nodes.push({
          id: nextId('invoke'),
          kind: 'invoke',
          label: name ?? 'invoke',
          target: functionRef,
          tenantId,
          sourceLine: lineOf(call),
        })
      } else if (isPromiseCall(call, 'all', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        nodes.push({ id: nextId('pall'), kind: 'promiseAll', label: name ?? 'promise.all', sourceLine: lineOf(call) })
      } else if (isPromiseCall(call, 'any', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        nodes.push({ id: nextId('pany'), kind: 'promiseAny', label: name ?? 'promise.any', sourceLine: lineOf(call) })
      } else if (isPromiseCall(call, 'race', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        nodes.push({ id: nextId('prace'), kind: 'promiseRace', label: name ?? 'promise.race', sourceLine: lineOf(call) })
      } else if (isPromiseCall(call, 'allSettled', contextNames)) {
        markDescendants(call, consumed)
        const name = getStringArg(call, 0)
        nodes.push({ id: nextId('psettled'), kind: 'promiseAllSettled', label: name ?? 'promise.allSettled', sourceLine: lineOf(call) })
      } else if (isWithRetryCall(call, contextNames)) {
        markDescendants(call, consumed)
        // withRetry(context, "name", fn, config) or withRetry(context, fn, config)
        const name = getStringArg(call, 1)
        nodes.push({
          id: nextId('retry'),
          kind: 'withRetry',
          label: name ?? 'withRetry',
          retryStrategy: getRetryStrategy(call),
          nestingType: getNestingType(call),
          sourceLine: lineOf(call),
          children: extractNestedFunctionNodes(call, sourceFile, microvm, microvmHandles),
        })
      } else if (isMicrovmFunctionCall(call, microvm.microvmNames)) {
        markDescendants(call, consumed)
        nodes.push({
          id: nextId('microvm'),
          kind: 'microvm',
          label: getStringArg(call, 1) ?? 'microvm',
          subType: 'Microvm',
          timeout: getTimeoutInfo(call),
          sourceLine: lineOf(call),
        })
      } else if (isMicrovmFunctionCall(call, microvm.sessionNames)) {
        markDescendants(call, consumed)
        const handler = resolveMicrovmHandler(call, microvm)
        const children = handler
          ? extractMicrovmHandlerNodes(handler, sourceFile, microvm)
          : []
        nodes.push({
          id: nextId('microvm'),
          kind: 'microvm',
          label: getStringArg(call, 1) ?? 'microvm session',
          subType: 'MicrovmSession',
          timeout: getTimeoutInfo(call),
          sourceLine: lineOf(call),
          ...(children.length > 0 ? { children } : {}),
        })
      } else if (isMicrovmJobCall(call, microvmHandles)) {
        markDescendants(call, consumed)
        nodes.push({
          id: nextId('microvm'),
          kind: 'microvm',
          label: getStringArg(call, 1) ?? 'microvm job',
          subType: 'MicrovmSessionJob',
          timeout: getTimeoutInfo(call),
          sourceLine: lineOf(call),
        })
      } else {
        // --- Function-reference following ---
        // Inline a helper (same file or imported) that receives the DurableContext.
        const target = resolveInlineTarget(call, contextNames, visited)
        if (target) {
          visited.add(target.fn)
          const inlinedNodes = resolver!.withBindings(target.fn, call, () => extractFromBlock(
            bodyStatements(target.fn),
            new Set([...contextNames, ...target.contextNames]),
            visited,
            sourceFile,
            microvm,
            microvmHandles,
          ))
          visited.delete(target.fn)
          if (inlinedNodes.length > 0) {
            markDescendants(call, consumed)
            nodes.push(...inlinedNodes)
          }
        }
      }
    }
  }

  return nodes
}

/** Resolve a call to a helper that receives the DurableContext and is not already being inlined. */
function resolveInlineTarget(
  call: CallExpression,
  contextNames: Set<string>,
  visited: Set<Node>,
): { fn: FunctionLike; contextNames: Set<string> } | undefined {
  if (!resolver || resolver.depth >= MAX_INLINE_DEPTH) return undefined
  const expr = call.getExpression()
  if (!Node.isIdentifier(expr) && !Node.isPropertyAccessExpression(expr)) return undefined
  const fn = resolver.resolveFunction(expr)
  if (!fn || visited.has(fn) || !fn.getBody()) return undefined
  const names = helperContextNames(fn, call, contextNames)
  return names.size > 0 ? { fn, contextNames: names } : undefined
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export class TypeScriptParser implements Parser {
  extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs']

  parseFile(filePath: string, options?: ParseOptions): WorkflowGraph {
    resetIds()

    const project = createProject(filePath, options?.tsconfig)
    const sourceFile = project.addSourceFileAtPath(filePath)
    const fileName = sourceFile.getBaseNameWithoutExtension()
    const name = options?.name ?? fileName
    resolver = new Resolver(project, sourceFile)

    try {
      return buildGraph(sourceFile, filePath, name)
    } finally {
      resolver = undefined
    }
  }
}

/** Build the workflow graph for the first withDurableExecution() handler in a file. */
function buildGraph(sourceFile: SourceFile, filePath: string, name: string): WorkflowGraph {
  const microvm = collectMicrovmInfo(sourceFile)

  // Find withDurableExecution() calls
  const durableCalls = sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)
    .filter((call) => call.getExpression().getText() === 'withDurableExecution')

  if (durableCalls.length === 0) {
    throw new Error(`No withDurableExecution() call found in ${filePath}`)
  }

  const durableCall = durableCalls[0]
  const handlerArg = durableCall.getArguments()[0]
  if (!handlerArg) {
    throw new Error('withDurableExecution() has no handler argument')
  }

  // The handler may be inline, a named function, imported, or wrapped (e.g. `middleware(handler)`).
  const handlerFn = isFunctionLike(handlerArg) ? handlerArg : resolver!.resolveFunction(handlerArg)
  const body = handlerFn?.getBody()
  if (!handlerFn || !body) {
    throw new Error('Handler function has no body')
  }
  const statements = bodyStatements(handlerFn)

  // Determine the context parameter name from the handler signature
  const contextNames = new Set<string>()
  const params = handlerFn.getParameters()
  for (const param of params) {
    const typeText = param.getTypeNode()?.getText() ?? ''
    if (typeText.includes('DurableContext')) {
      contextNames.add(param.getName())
    }
  }
  // Fallback: the SDK passes the context second, plus common names
  if (contextNames.size === 0) {
    const second = params[1]?.getNameNode()
    if (second && Node.isIdentifier(second)) contextNames.add(second.getText())
    contextNames.add('context')
    contextNames.add('ctx')
  }

  const workflowNodes = extractFromBlock(
    statements,
    contextNames,
    new Set(),
    sourceFile,
    microvm,
    new Set(),
  )

  const startNode: WorkflowNode = {
    id: 'node_start',
    kind: 'start',
    label: 'Start',
    sourceLine: handlerArg.getStartLineNumber(),
  }
  const endNode: WorkflowNode = {
    id: 'node_end',
    kind: 'end',
    label: 'End',
    // Land on the last statement, not the handler's closing brace.
    sourceLine: statements.length > 0
      ? statements[statements.length - 1].getEndLineNumber()
      : body.getStartLineNumber(),
  }
  const allNodes = [startNode, ...workflowNodes, endNode]
  const edges = buildEdges(allNodes)
  const otel = detectTypeScriptOtel(sourceFile.getFullText(), filePath)

  return { name, nodes: allNodes, edges, ...(otel ? { otel } : {}) }
}
