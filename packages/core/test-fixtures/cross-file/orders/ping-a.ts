import type { DurableContext } from '@aws/durable-execution-sdk-js'
import { pingB } from './ping-b'

export async function pingA(ctx: DurableContext): Promise<void> {
  await ctx.step('ping-a', async () => 'a')
  await pingB(ctx)
}
