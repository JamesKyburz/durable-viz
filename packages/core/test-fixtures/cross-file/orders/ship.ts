import type { DurableContext } from '@aws/durable-execution-sdk-js'

type Dispatch = (context: DurableContext, orderId: string) => Promise<unknown>

export async function shipOrder(ctx: DurableContext, orderId: string, dispatch: Dispatch): Promise<void> {
  await ctx.runInChildContext('ship-order', async (child) => {
    await dispatch(child, orderId)
  })
}
