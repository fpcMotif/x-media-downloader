import { setTimeout as sleep } from 'node:timers/promises'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfirmStrip, useConfirmStrip } from './confirm-strip'

function Harness() {
  const control = useConfirmStrip()
  return (
    <ConfirmStrip
      control={control}
      sentence="Erase everything."
      confirmLabel="Erase"
      kind="one-shot"
      onConfirm={() => {}}
    >
      <button type="button" onClick={control.arm}>
        Arm
      </button>
    </ConfirmStrip>
  )
}

const buttonNamed = (root: HTMLElement, name: string): HTMLButtonElement => {
  const match = [...root.querySelectorAll('button')].find((b) => b.textContent === name)
  if (!match) throw new Error(`no button named ${name}`)
  return match
}

describe('ConfirmStrip focus', () => {
  let root: HTMLElement

  beforeEach(async () => {
    root = document.createElement('div')
    document.body.append(root)
    await act(() => render(<Harness />, root))
  })

  afterEach(async () => {
    await act(() => render(null, root))
    root.remove()
  })

  it('moves focus to Cancel when armed, and keeps it there across ticks', async () => {
    const arm = buttonNamed(root, 'Arm')
    arm.focus()
    await act(() => arm.click())
    const cancel = buttonNamed(root, 'Cancel')
    expect(document.activeElement).toBe(cancel)

    await act(() => sleep(120))
    expect(document.activeElement).toBe(cancel)
  })

  it('focuses Cancel again on every new arm', async () => {
    await act(() => buttonNamed(root, 'Arm').click())
    await act(() => buttonNamed(root, 'Cancel').click())
    buttonNamed(root, 'Arm').focus()
    await act(() => buttonNamed(root, 'Arm').click())
    expect(document.activeElement).toBe(buttonNamed(root, 'Cancel'))
  })
})
