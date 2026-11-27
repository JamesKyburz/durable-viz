import type { DurableContext } from '@aws/durable-execution-sdk-js'

export async function record(ctx: DurableContext): Promise<void> {
  await ctx.step(`audit-${'order'}`, async () => true)
}
