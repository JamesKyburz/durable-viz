import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { TypeScriptParser } from './typescript.js'
import { findNearestTsconfig } from './typescript-resolve.js'
import type { WorkflowNode } from '../graph.js'

const parser = new TypeScriptParser()
const fixturesDir = resolve(import.meta.dirname, '../../../..', 'packages/core/test-fixtures/cross-file')
const handlerPath = resolve(fixturesDir, 'handler.ts')

function find(nodes: WorkflowNode[], label: string): WorkflowNode {
  const node = nodes.find((n) => n.label === label)
  assert.ok(node, `expected a node labelled ${label}, got ${nodes.map((n) => n.label).join(', ')}`)
  return node
}

describe('TypeScriptParser cross-file resolution', () => {
  it('finds the nearest tsconfig.json above the handler', () => {
    assert.equal(findNearestTsconfig(handlerPath), resolve(fixturesDir, 'tsconfig.json'))
  })

  it('follows imported helpers through tsconfig paths, barrels, and namespace imports', () => {
    const graph = parser.parseFile(handlerPath)
    assert.deepEqual(graph.nodes.map((n) => n.label), [
      'Start',
      'reserve-stock',
      'charge-card',
      'wait: cool-off',
      'wait: settle',
      'ship-order',
      'audit-order',
      'ping-a',
      'ping-b',
      'notify-customer',
      'loop: let attempt = 1; attempt <= 2; attempt++ x2',
      'wait: attempt-?',
      'End',
    ])
  })

  it('resolves names from const objects, enums, and single-return functions', () => {
    const graph = parser.parseFile(handlerPath)
    find(graph.nodes, 'reserve-stock')
    find(graph.nodes, 'wait: cool-off')
    find(graph.nodes, 'notify-customer')
  })

  it('keeps the static parts of a returned template and marks dynamic parts with ?', () => {
    const graph = parser.parseFile(handlerPath)
    find(graph.nodes, 'wait: attempt-?')
  })

  it('names a wrapper step from the options passed at the call site', () => {
    const graph = parser.parseFile(handlerPath)
    assert.equal(find(graph.nodes, 'charge-card').kind, 'step')
    assert.equal(find(graph.nodes, 'wait: settle').kind, 'wait')
  })

  it('follows a callback passed into a helper', () => {
    const graph = parser.parseFile(handlerPath)
    const child = find(graph.nodes, 'ship-order')
    assert.equal(child.kind, 'runInChildContext')
    assert.deepEqual(child.children?.map((n) => [n.kind, n.label, n.target]), [
      ['invoke', 'dispatch-courier', 'courier-function'],
    ])
  })

  it('inlines each helper in an import cycle once', () => {
    const graph = parser.parseFile(handlerPath)
    assert.equal(graph.nodes.filter((n) => n.label === 'ping-a').length, 1)
    assert.equal(graph.nodes.filter((n) => n.label === 'ping-b').length, 1)
  })

  it('places nodes from other files on the call site in the handler file', () => {
    const graph = parser.parseFile(handlerPath)
    assert.equal(find(graph.nodes, 'reserve-stock').sourceLine, 13)
    assert.equal(find(graph.nodes, 'charge-card').sourceLine, 14)
    assert.equal(find(graph.nodes, 'wait: settle').sourceLine, 14)
    assert.equal(find(graph.nodes, 'ship-order').sourceLine, 15)
    assert.equal(find(graph.nodes, 'ping-b').sourceLine, 17)
  })

  it('unwraps middleware around an expression-bodied handler with an untyped context', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'untyped-handler.ts'))
    assert.deepEqual(graph.nodes.map((n) => n.label), ['Start', 'reserve-stock', 'End'])
  })

  it('follows a default export', () => {
    const graph = parser.parseFile(resolve(fixturesDir, 'default-export-handler.ts'))
    assert.deepEqual(graph.nodes.map((n) => n.label), ['Start', 'finish-order', 'End'])
  })

  it('uses an explicit tsconfig when given one', () => {
    const graph = parser.parseFile(handlerPath, { tsconfig: resolve(fixturesDir, 'tsconfig.json') })
    find(graph.nodes, 'charge-card')
  })

  it('falls back to source text when a tsconfig does not map the import alias', () => {
    const coreTsconfig = resolve(fixturesDir, '../../tsconfig.json')
    const graph = parser.parseFile(handlerPath, { tsconfig: coreTsconfig })
    find(graph.nodes, 'STEP.RESERVE')
    find(graph.nodes, 'audit-order')
  })

  it('reports a missing explicit tsconfig', () => {
    assert.throws(
      () => parser.parseFile(handlerPath, { tsconfig: resolve(fixturesDir, 'missing.json') }),
      /tsconfig not found/,
    )
  })
})
