import type { DurableContext } from '@aws/durable-execution-sdk-js'
import { Pause, runTraced, STEP, tracedWait } from '@lib/index'

export async function chargeOrder(ctx: DurableContext, orderId: string): Promise<void> {
  await runTraced(ctx, { name: STEP.CHARGE, run: async () => orderId })
  await ctx.wait(Pause.COOL_OFF, { seconds: 5 })
  await tracedWait({ ctx, name: 'settle' })
}
