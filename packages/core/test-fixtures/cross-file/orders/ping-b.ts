import type { DurableContext } from '@aws/durable-execution-sdk-js'
import { pingA } from './ping-a'

export async function pingB(ctx: DurableContext): Promise<void> {
  await ctx.step('ping-b', async () => 'b')
  await pingA(ctx)
}
