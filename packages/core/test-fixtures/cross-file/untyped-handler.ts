import { withDurableExecution } from '@aws/durable-execution-sdk-js'
import { STEP, withLogging } from '@lib/index'

export const handler = withDurableExecution(withLogging(async (_event: unknown, durable) => durable.step(STEP.RESERVE, async () => 1)))
