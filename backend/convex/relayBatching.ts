const MAX_FLIGHTS = 4

export async function retrying<Out>(
  run: () => Promise<Out>,
  attempts: number,
  baseMs: number,
): Promise<Out> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      if (attempt >= attempts) throw error instanceof Error ? error : new Error(String(error))
      await new Promise((resolve) => setTimeout(resolve, baseMs * 2 ** (attempt - 1)))
    }
  }
}

export function coalesce<In, Out>(
  flush: (inputs: In[]) => Promise<Out[]>,
): (input: In) => Promise<Out> {
  interface Waiter {
    input: In
    resolve: (output: Out) => void
    reject: (error: Error) => void
  }
  let pending: Waiter[] = []
  let flights = 0
  let scheduled = false
  const launch = async (): Promise<void> => {
    await Promise.resolve()
    scheduled = false
    if (pending.length === 0) return
    const batch = pending
    pending = []
    flights++
    try {
      const outputs = await flush(batch.map((waiter) => waiter.input))
      if (outputs.length !== batch.length) throw new Error('Coalesced reply length mismatch')
      batch.forEach((waiter, index) => waiter.resolve(outputs[index]!))
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))
      for (const waiter of batch) waiter.reject(failure)
    } finally {
      flights--
      schedule()
    }
  }
  const schedule = (): void => {
    if (scheduled || pending.length === 0 || flights >= MAX_FLIGHTS) return
    scheduled = true
    void launch()
  }
  return (input) =>
    new Promise((resolve, reject) => {
      pending.push({ input, resolve, reject })
      schedule()
    })
}
