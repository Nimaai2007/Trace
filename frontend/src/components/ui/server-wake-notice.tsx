'use client'
import { useEffect, useState } from 'react'
import { subscribeServerWakeup } from '@/lib/api'

export function ServerWakeNotice() {
  const [wakingUp, setWakingUp] = useState(false)

  useEffect(() => {
    return subscribeServerWakeup(setWakingUp)
  }, [])

  if (!wakingUp) return null

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-5 z-50 flex justify-center px-4">
      <div
        role="status"
        aria-live="polite"
        className="animate-rise flex items-center gap-2.5 rounded-[10px] border border-border bg-linen px-4 py-2.5 text-sm font-medium text-ink shadow-[0_12px_28px_-14px_rgb(42_32_24/45%)]"
      >
        <span aria-hidden="true" className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-high" />
        Server is waking up, this can take a minute
      </div>
    </div>
  )
}
