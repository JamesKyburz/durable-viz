export const STEP = {
  RESERVE: 'reserve-stock',
  CHARGE: 'charge-card',
} as const

export enum Pause {
  COOL_OFF = 'cool-off',
}

export function notifyName(): string {
  return 'notify-customer'
}

export const attemptName = (attempt: number): string => `attempt-${attempt}`
