import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'
import { attemptName, notifyName, STEP, withLogging } from '@lib/index'
import { chargeOrder } from './orders/charge'
import { shipOrder } from './orders/ship'
import * as audit from './orders/audit'
import { pingA } from './orders/ping-a'

interface OrderEvent {
  orderId: string
}

const orderWorkflow = async (event: OrderEvent, context: DurableContext) => {
  await context.step(STEP.RESERVE, async () => event.orderId)
  await chargeOrder(context, event.orderId)
  await shipOrder(context, event.orderId, (c, id) => c.invoke('dispatch-courier', 'courier-function', { id }))
  await audit.record(context)
  await pingA(context)
  await context.step(notifyName(), async () => 'sent')
  for (let attempt = 1; attempt <= 2; attempt++) {
    await context.wait(attemptName(attempt), { seconds: attempt })
  }
}

export const handler = withDurableExecution(withLogging(orderWorkflow))
