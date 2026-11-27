/**
 * Cross-file resolution for the TypeScript/JavaScript parser.
 *
 * Follows identifiers to the values they hold, across imports, re-exports,
 * `paths` aliases from the nearest tsconfig.json, const objects, enums, and
 * the arguments bound to an inlined helper's parameters.
 */

import { existsSync } from 'node:fs'
import { dirname, join, parse as parsePath, resolve } from 'node:path'
import {
  Node,
  Project,
  ts,
  type ArrowFunction,
  type CallExpression,
  type FunctionDeclaration,
  type FunctionExpression,
  type ParameterDeclaration,
  type SourceFile,
} from 'ts-morph'

export type FunctionLike = FunctionDeclaration | ArrowFunction | FunctionExpression

/** Maximum number of nested helper calls inlined into one diagram path. */
export const MAX_INLINE_DEPTH = 12

/** Maximum number of hops followed when resolving one value. */
const MAX_VALUE_HOPS = 32

/** A resolved value and the binding frame it must be evaluated in. */
interface Resolved {
  node: Node
  frame: number
}

/** Arguments bound to an inlined helper's parameters. */
interface Frame {
  bindings: Map<ParameterDeclaration, Node>
  caller: number
}

/** Walk up from a file to the nearest tsconfig.json. */
export function findNearestTsconfig(filePath: string): string | undefined {
  let dir = dirname(resolve(filePath))
  const { root } = parsePath(dir)
  while (true) {
    const candidate = join(dir, 'tsconfig.json')
    if (existsSync(candidate)) return candidate
    if (dir === root) return undefined
    dir = dirname(dir)
  }
}

/** Create a project that reads compiler options (including `paths`) from a tsconfig, if one loads. */
export function createProject(filePath: string, tsconfig?: string): Project {
  const tsConfigFilePath = tsconfig ? resolve(tsconfig) : findNearestTsconfig(filePath)
  if (tsconfig && !existsSync(tsConfigFilePath!)) {
    throw new Error(`tsconfig not found: ${tsConfigFilePath}`)
  }
  if (tsConfigFilePath) {
    try {
      return new Project({
        tsConfigFilePath,
        compilerOptions: { allowJs: true },
        skipAddingFilesFromTsConfig: true,
        skipFileDependencyResolution: true,
      })
    } catch (err) {
      if (tsconfig) throw err
    }
  }
  return new Project({ compilerOptions: { allowJs: true }, skipAddingFilesFromTsConfig: true })
}

export function isFunctionLike(node: Node | undefined): node is FunctionLike {
  return !!node && (Node.isFunctionDeclaration(node) || Node.isArrowFunction(node) || Node.isFunctionExpression(node))
}

/** Strip wrappers that do not change a value: `as`, `satisfies`, `!`, parentheses, `await`. */
function unwrapExpression(node: Node): Node {
  let current = node
  while (
    Node.isAsExpression(current) ||
    Node.isSatisfiesExpression(current) ||
    Node.isNonNullExpression(current) ||
    Node.isParenthesizedExpression(current) ||
    Node.isTypeAssertion(current) ||
    Node.isAwaitExpression(current)
  ) {
    current = current.getExpression()
  }
  return current
}

export class Resolver {
  private readonly frames: Frame[] = []
  private readonly callSiteLines: number[] = []
  private readonly moduleCache = new Map<string, SourceFile | null>()

  constructor(
    private readonly project: Project,
    private readonly entryFile: SourceFile,
  ) {}

  get depth(): number {
    return this.frames.length
  }

  /** Line in the entry file: nodes from other files land on the call site that inlined them. */
  lineOf(node: Node): number {
    if (node.getSourceFile() === this.entryFile) return node.getStartLineNumber()
    return this.callSiteLines[this.callSiteLines.length - 1] ?? node.getStartLineNumber()
  }

  /** Run `body` with `fn`'s parameters bound to the arguments of `call`. */
  withBindings<T>(fn: FunctionLike, call: CallExpression, body: () => T): T {
    const bindings = new Map<ParameterDeclaration, Node>()
    const args = call.getArguments()
    fn.getParameters().forEach((param, index) => {
      const arg = args[index]
      if (arg && !param.isRestParameter() && !Node.isSpreadElement(arg)) bindings.set(param, arg)
    })
    this.frames.push({ bindings, caller: this.frames.length - 1 })
    this.callSiteLines.push(this.lineOf(call))
    try {
      return body()
    } finally {
      this.frames.pop()
      this.callSiteLines.pop()
    }
  }

  /** Resolve a module specifier to a project source file, skipping packages and declaration files. */
  resolveModule(specifier: string, fromFile: SourceFile): SourceFile | undefined {
    const key = `${fromFile.getFilePath()}\0${specifier}`
    const cached = this.moduleCache.get(key)
    if (cached !== undefined) return cached ?? undefined

    const result = ts.resolveModuleName(
      specifier,
      fromFile.getFilePath(),
      this.project.getCompilerOptions(),
      ts.sys,
    ).resolvedModule
    let file: SourceFile | undefined
    if (result && !result.isExternalLibraryImport && !result.resolvedFileName.endsWith('.d.ts')) {
      file = this.project.getSourceFile(result.resolvedFileName) ?? this.project.addSourceFileAtPathIfExists(result.resolvedFileName)
    }
    this.moduleCache.set(key, file ?? null)
    return file
  }

  /** Find the declaration a module exports under `name`, following re-exports. */
  resolveExport(file: SourceFile, name: string, seen = new Set<string>()): Node | undefined {
    const key = `${file.getFilePath()}#${name}`
    if (seen.has(key) || seen.size > MAX_VALUE_HOPS) return undefined
    seen.add(key)

    if (name === 'default') {
      for (const assignment of file.getExportAssignments()) {
        if (!assignment.isExportEquals()) return assignment.getExpression()
      }
      const fn = file.getFunctions().find((f) => f.isDefaultExport())
      if (fn) return fn
    }

    const local = file.getFunction(name) ?? file.getVariableDeclaration(name) ?? file.getEnum(name)
    if (local) return local

    for (const declaration of file.getExportDeclarations()) {
      const specifier = declaration.getModuleSpecifierValue()
      const target = specifier ? this.resolveModule(specifier, file) : undefined
      const named = declaration.getNamedExports()
      for (const exported of named) {
        const exportedName = exported.getAliasNode()?.getText() ?? exported.getName()
        if (exportedName !== name) continue
        if (specifier) return target ? this.resolveExport(target, exported.getName(), seen) : undefined
        return this.resolveModuleScopeName(file, exported.getName(), seen)
      }
      if (named.length === 0 && !declaration.getNamespaceExport() && target) {
        const found = this.resolveExport(target, name, seen)
        if (found) return found
      }
    }

    return this.resolveModuleScopeName(file, name, seen)
  }

  /** Find a module-scope name that a file imports from another module. */
  private resolveModuleScopeName(file: SourceFile, name: string, seen: Set<string>): Node | undefined {
    const local = file.getFunction(name) ?? file.getVariableDeclaration(name) ?? file.getEnum(name)
    if (local) return local
    for (const declaration of file.getImportDeclarations()) {
      for (const imported of declaration.getNamedImports()) {
        const localName = imported.getAliasNode()?.getText() ?? imported.getName()
        if (localName === name) return this.followImport(imported, seen)
      }
      if (declaration.getDefaultImport()?.getText() === name) {
        return this.followImport(declaration.getImportClauseOrThrow(), seen)
      }
    }
    return undefined
  }

  /** Follow an import specifier, default import, or namespace import to the exporting declaration or module. */
  private followImport(node: Node, seen = new Set<string>()): Node | undefined {
    const declaration = node.getFirstAncestor((a) => Node.isImportDeclaration(a))
    if (!declaration || !Node.isImportDeclaration(declaration)) return undefined
    const target = this.resolveModule(declaration.getModuleSpecifierValue(), declaration.getSourceFile())
    if (!target) return undefined
    if (Node.isImportSpecifier(node)) return this.resolveExport(target, node.getName(), seen)
    if (Node.isImportClause(node)) return this.resolveExport(target, 'default', seen)
    if (Node.isNamespaceImport(node)) return target
    return undefined
  }

  /** Map a declaration to the node that holds its value. */
  private declarationValue(declaration: Node, frame: number, hops: number): Resolved | undefined {
    if (Node.isImportSpecifier(declaration) || Node.isImportClause(declaration) || Node.isNamespaceImport(declaration)) {
      const target = this.followImport(declaration)
      return target ? this.declarationValue(target, frame, hops + 1) : undefined
    }
    if (Node.isVariableDeclaration(declaration)) {
      const initializer = declaration.getInitializer()
      if (!initializer) return undefined
      if (declaration.getVariableStatement()?.getDeclarationKind() !== 'const' && !isFunctionLike(unwrapExpression(initializer))) {
        return undefined
      }
      return this.resolveValue(initializer, frame, hops + 1)
    }
    if (Node.isParameterDeclaration(declaration)) {
      const bound = this.findBinding(declaration, frame)
      return bound ? this.resolveValue(bound.arg, bound.frame, hops + 1) : undefined
    }
    if (Node.isBindingElement(declaration)) {
      return this.bindingElementValue(declaration, frame, hops)
    }
    if (Node.isShorthandPropertyAssignment(declaration)) {
      const symbol = declaration.getValueSymbol()
      const target = symbol?.getDeclarations()[0]
      return target ? this.declarationValue(target, frame, hops + 1) : undefined
    }
    if (Node.isExportAssignment(declaration)) {
      return this.resolveValue(declaration.getExpression(), frame, hops + 1)
    }
    return { node: declaration, frame }
  }

  /** Resolve `{ name }` in `const { name } = options` or a destructured parameter. */
  private bindingElementValue(element: Node, frame: number, hops: number): Resolved | undefined {
    if (!Node.isBindingElement(element)) return undefined
    const pattern = element.getParent()
    if (!Node.isObjectBindingPattern(pattern)) return undefined
    const owner = pattern.getParent()
    let base: Resolved | undefined
    if (Node.isVariableDeclaration(owner)) {
      const initializer = owner.getInitializer()
      base = initializer ? this.resolveValue(initializer, frame, hops + 1) : undefined
    } else if (Node.isParameterDeclaration(owner)) {
      const bound = this.findBinding(owner, frame)
      base = bound ? this.resolveValue(bound.arg, bound.frame, hops + 1) : undefined
    } else if (Node.isBindingElement(owner)) {
      base = this.bindingElementValue(owner, frame, hops + 1)
    }
    const propertyName = element.getPropertyNameNode()?.getText() ?? element.getName()
    const value = base ? this.propertyOf(base, propertyName, hops + 1) : undefined
    if (value) return value
    const fallback = element.getInitializer()
    return fallback ? this.resolveValue(fallback, frame, hops + 1) : undefined
  }

  /** Find the argument bound to a parameter in the nearest frame at or below `frame`. */
  private findBinding(param: ParameterDeclaration, frame: number): { arg: Node; frame: number } | undefined {
    for (let index = Math.min(frame, this.frames.length - 1); index >= 0; index--) {
      const arg = this.frames[index].bindings.get(param)
      if (arg) return { arg, frame: this.frames[index].caller }
    }
    return undefined
  }

  /** Read a property from a resolved object literal, enum, or module. */
  private propertyOf(base: Resolved, name: string, hops: number): Resolved | undefined {
    const { node, frame } = base
    if (Node.isObjectLiteralExpression(node)) {
      const property = node.getProperty((p) => {
        if (Node.isPropertyAssignment(p) || Node.isShorthandPropertyAssignment(p) || Node.isMethodDeclaration(p)) {
          return p.getName().replace(/^['"]|['"]$/g, '') === name
        }
        return false
      })
      if (Node.isPropertyAssignment(property)) {
        const initializer = property.getInitializer()
        return initializer ? this.resolveValue(initializer, frame, hops + 1) : undefined
      }
      if (Node.isShorthandPropertyAssignment(property)) {
        return this.resolveValue(property.getNameNode(), frame, hops + 1, property)
      }
      if (Node.isMethodDeclaration(property)) return { node: property, frame }
      return undefined
    }
    if (Node.isEnumDeclaration(node)) {
      const member = node.getMember(name)
      if (!member) return undefined
      const initializer = member.getInitializer()
      return initializer ? this.resolveValue(initializer, frame, hops + 1) : { node: member, frame }
    }
    if (Node.isSourceFile(node)) {
      const declaration = this.resolveExport(node, name)
      return declaration ? this.declarationValue(declaration, frame, hops + 1) : undefined
    }
    return undefined
  }

  /**
   * Resolve an expression to the most concrete node behind it: a literal,
   * object literal, enum, module, function, or the expression itself.
   */
  resolveValue(expression: Node, frame = this.frames.length - 1, hops = 0, shorthand?: Node): Resolved | undefined {
    if (hops > MAX_VALUE_HOPS) return undefined
    const node = unwrapExpression(expression)

    if (Node.isIdentifier(node)) {
      const declaration = shorthand
        ? (Node.isShorthandPropertyAssignment(shorthand) ? shorthand.getValueSymbol()?.getDeclarations()[0] : undefined)
        : node.getSymbol()?.getDeclarations()[0]
      if (!declaration) return undefined
      return this.declarationValue(declaration, frame, hops + 1)
    }
    if (Node.isPropertyAccessExpression(node)) {
      const base = this.resolveValue(node.getExpression(), frame, hops + 1)
      return base ? this.propertyOf(base, node.getName(), hops + 1) : undefined
    }
    if (Node.isElementAccessExpression(node)) {
      const argument = node.getArgumentExpression()
      const key = argument ? this.resolveText(argument, undefined, frame, hops + 1) : undefined
      const base = key !== undefined ? this.resolveValue(node.getExpression(), frame, hops + 1) : undefined
      return base && key !== undefined ? this.propertyOf(base, key, hops + 1) : undefined
    }
    return { node, frame }
  }

  /**
   * Resolve an expression to its static string value. Inside template
   * literals, parts that are not static become `dynamic` (when given);
   * otherwise any dynamic part makes the whole value undefined.
   */
  resolveText(expression: Node, dynamic?: string, frame = this.frames.length - 1, hops = 0): string | undefined {
    if (hops > MAX_VALUE_HOPS) return undefined
    const resolved = this.resolveValue(expression, frame, hops + 1)
    if (!resolved) return undefined
    const { node } = resolved
    if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) return node.getLiteralValue()
    if (Node.isNumericLiteral(node)) return node.getText()
    if (Node.isEnumMember(node)) return node.getName()
    if (Node.isTemplateExpression(node)) return this.templateText(node, dynamic, resolved.frame, hops)
    if (Node.isCallExpression(node)) return this.returnedText(node, dynamic, resolved.frame, hops)
    return undefined
  }

  private templateText(node: Node, dynamic: string | undefined, frame: number, hops: number): string | undefined {
    if (!Node.isTemplateExpression(node)) return undefined
    let text = node.getHead().getLiteralText()
    for (const span of node.getTemplateSpans()) {
      const part = this.resolveText(span.getExpression(), dynamic, frame, hops + 1) ?? dynamic
      if (part === undefined) return undefined
      text += part + span.getLiteral().getLiteralText()
    }
    return text
  }

  /** Static text returned by a call to a function whose body returns one expression. */
  private returnedText(call: CallExpression, dynamic: string | undefined, frame: number, hops: number): string | undefined {
    const fn = this.resolveFunction(call.getExpression(), frame)
    if (!fn) return undefined
    const body = fn.getBody()
    let returned: Node | undefined
    if (body && Node.isBlock(body)) {
      const statements = body.getStatements()
      const only = statements.length === 1 ? statements[0] : undefined
      returned = only && Node.isReturnStatement(only) ? only.getExpression() : undefined
    } else {
      returned = body
    }
    if (!returned) return undefined
    return this.withBindings(fn, call, () => this.resolveText(returned!, dynamic, this.frames.length - 1, hops + 1))
  }

  /** Resolve a callee or handler expression to a function, unwrapping wrapper calls such as `middleware(fn)`. */
  resolveFunction(expression: Node, frame = this.frames.length - 1, hops = 0): FunctionLike | undefined {
    if (hops > MAX_VALUE_HOPS) return undefined
    const resolved = this.resolveValue(expression, frame, hops + 1)
    if (!resolved) return undefined
    const { node } = resolved
    if (isFunctionLike(node)) return node
    if (Node.isMethodDeclaration(node)) return undefined
    if (Node.isCallExpression(node)) {
      for (const arg of [...node.getArguments()].reverse()) {
        const fn = this.resolveFunction(arg, resolved.frame, hops + 1)
        if (fn) return fn
      }
    }
    return undefined
  }
}
