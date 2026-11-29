import { render } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useLingeringValue } from './collapse'

let renders = 0

function Probe({ message }: { readonly message: string }) {
  renders += 1
  return <p>{useLingeringValue(message === '' ? null : message) ?? 'empty'}</p>
}

describe('useLingeringValue', () => {
  let root: HTMLElement

  beforeEach(() => {
    vi.useFakeTimers()
    renders = 0
    root = document.createElement('div')
    document.body.append(root)
  })

  afterEach(async () => {
    await act(() => render(null, root))
    root.remove()
    vi.useRealTimers()
  })

  const show = (message: string): Promise<void> =>
    act(() => render(<Probe message={message} />, root))
  const wait = (ms: number): Promise<void> => act(() => void vi.advanceTimersByTime(ms))

  it('keeps the latest message on screen while it collapses, then redraws empty', async () => {
    await show('first')
    await show('second')
    await show('')
    expect(root.textContent).toBe('second')

    const rendersBeforeTimer = renders
    await wait(400)
    expect(renders).toBeGreaterThan(rendersBeforeTimer)
    expect(root.textContent).toBe('empty')
  })

  it('drops the pending clear when a new message arrives', async () => {
    await show('first')
    await show('')
    await show('again')
    await wait(400)
    expect(root.textContent).toBe('again')
  })
})
