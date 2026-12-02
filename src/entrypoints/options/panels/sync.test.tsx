import { render } from 'preact'
import { act } from 'preact/test-utils'
import { Option, Schema } from 'effect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import { useCloudStatusPolling } from './sync'

const decodeTag = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))

function PollingProbe({ uploadOn }: { readonly uploadOn: boolean }) {
  const status = useCloudStatusPolling(uploadOn)
  return <output>{Option.isSome(status) ? String(status.value.summary.pending) : 'none'}</output>
}

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('useCloudStatusPolling', () => {
  let root: HTMLElement
  let hidden = false
  let originalSendMessage: typeof browser.runtime.sendMessage

  const setHidden = (next: boolean): void => {
    hidden = next
    document.dispatchEvent(new Event('visibilitychange'))
  }

  beforeEach(() => {
    fakeBrowser.reset()
    vi.useFakeTimers()
    hidden = false
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
    originalSendMessage = browser.runtime.sendMessage
    root = document.createElement('div')
    document.body.append(root)
  })

  afterEach(async () => {
    await act(() => render(null, root))
    root.remove()
    browser.runtime.sendMessage = originalSendMessage
    vi.useRealTimers()
  })

  it('uses 2s polling when active, backs off to 15s when idle, and pauses when hidden', async () => {
    let pending = 2
    const calls: string[] = []
    browser.runtime.sendMessage = async (msg) => {
      const tagged = decodeTag(msg)
      if (Option.isSome(tagged)) calls.push(tagged.value._tag)
      return {
        summary: { pending, uploading: 0, succeeded: 1, failed: 0, dead: 0, skipped: 0 },
        lastError: null,
      }
    }

    await act(() => render(<PollingProbe uploadOn />, root))
    await flush()
    expect(calls).toEqual(['CloudStatusRequest'])
    expect(root.textContent).toBe('2')

    await act(() => {
      vi.advanceTimersByTime(1999)
    })
    await flush()
    expect(calls).toHaveLength(1)

    await act(() => {
      vi.advanceTimersByTime(1)
    })
    await flush()
    expect(calls).toHaveLength(2)

    pending = 0
    await act(() => {
      vi.advanceTimersByTime(2000)
    })
    await flush()
    expect(calls).toHaveLength(3)
    expect(root.textContent).toBe('0')

    await act(() => {
      vi.advanceTimersByTime(14_999)
    })
    await flush()
    expect(calls).toHaveLength(3)

    await act(() => {
      vi.advanceTimersByTime(1)
    })
    await flush()
    expect(calls).toHaveLength(4)

    setHidden(true)
    await act(() => {
      vi.advanceTimersByTime(30_000)
    })
    await flush()
    expect(calls).toHaveLength(4)

    pending = 3
    setHidden(false)
    await flush()
    expect(calls).toHaveLength(5)
    expect(root.textContent).toBe('3')
  })

  it('does not poll on mount while hidden and cleans up listener on unmount and toggle off', async () => {
    hidden = true
    const calls: string[] = []
    browser.runtime.sendMessage = async (msg) => {
      const tagged = decodeTag(msg)
      if (Option.isSome(tagged)) calls.push(tagged.value._tag)
      return {
        summary: { pending: 0, uploading: 0, succeeded: 0, failed: 0, dead: 0, skipped: 0 },
        lastError: null,
      }
    }

    await act(() => render(<PollingProbe uploadOn />, root))
    await flush()
    expect(calls).toEqual([])

    setHidden(false)
    await flush()
    expect(calls).toHaveLength(1)

    await act(() => render(<PollingProbe uploadOn={false} />, root))
    expect(root.textContent).toBe('none')
    await act(() => {
      vi.advanceTimersByTime(30_000)
    })
    await flush()
    expect(calls).toHaveLength(1)

    await act(() => render(null, root))
    setHidden(true)
    setHidden(false)
    await act(() => {
      vi.advanceTimersByTime(30_000)
    })
    await flush()
    expect(calls).toHaveLength(1)
  })
})
