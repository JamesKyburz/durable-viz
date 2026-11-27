import type { DurableContext } from '@aws/durable-execution-sdk-js'

export interface TracedStep<T> {
  name: string
  run: () => Promise<T>
}

export async function tracedStep<T>(context: DurableContext, options: TracedStep<T>): Promise<T> {
  const { name, run } = options
  return context.step(name, run)
}

export async function tracedWait(opts: { ctx: DurableContext; name: string }): Promise<void> {
  await opts.ctx.wait(opts.name, { seconds: 1 })
}
