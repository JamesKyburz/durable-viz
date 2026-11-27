import type { DurableContext } from '@aws/durable-execution-sdk-js'

export default async function finish(ctx: DurableContext): Promise<void> {
  await ctx.step('finish-order', async () => true)
}
