import { withDurableExecution, type DurableContext } from '@aws/durable-execution-sdk-js'
import finish from './orders/finish'

export const handler = withDurableExecution(async (_event: unknown, context: DurableContext) => {
  await finish(context)
})
