// @vitest-environment jsdom
import { describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { ReactNode } from 'react'
import { OptionFieldsBlock } from '@/components/skyal/OptionFieldsBlock'
import type { OptionField } from '@/lib/order'

/**
 * Interaction test: a dropdown with mixed choices
 * `[{ value: 'Gold', image }, 'Silver']` must render two choices, show a
 * thumbnail on the first, and clicking it must emit `{ colour: 'Gold' }` —
 * the plain string value, never the object.
 */

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

function render(ui: ReactNode) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => root.render(ui))
  return {
    container,
    rerender: (next: ReactNode) => act(() => root.render(next)),
    unmount: () => act(() => root.unmount()),
  }
}

const IMAGE_FIELD: OptionField = {
  key: 'colour',
  label: 'Colour',
  type: 'dropdown',
  required: true,
  choices: [{ value: 'Gold', image: 'https://x/g.png' }, 'Silver'],
}

describe('OptionFieldsBlock — image choice selection', () => {
  test('opens the swatch palette and selecting a choice emits { colour: "Gold" }', () => {
    const onChange = vi.fn()
    const { container, unmount } = render(
      <OptionFieldsBlock
        service={{ optionFields: [IMAGE_FIELD] }}
        values={{}}
        onChange={onChange}
        variant=""
        onVariantChange={() => {}}
      />,
    )

    // The trigger is a palette button, not a native select.
    const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')
    expect(trigger).not.toBeNull()
    expect(container.querySelector('select')).toBeNull()
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(0)

    act(() => {
      trigger!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })

    const options = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    expect(options).toHaveLength(3) // placeholder + Gold + Silver

    const gold = options.find((option) => option.textContent?.includes('Gold'))!
    const silver = options.find((option) => option.textContent?.includes('Silver'))!
    const image = gold.querySelector('img')
    expect(image).not.toBeNull()
    expect(image!.getAttribute('src')).toBe('https://x/g.png')
    expect(silver.querySelector('img')).toBeNull() // plain string → colour fallback

    // Selecting Gold emits the string value keyed by the field.
    act(() => {
      gold.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith({ colour: 'Gold' })

    unmount()
  })

  test('mixed choices normalize objects with or without images', () => {
    const onChange = vi.fn()
    const { container, unmount } = render(
      <OptionFieldsBlock
        service={{
          optionFields: [
            {
              key: 'material',
              label: 'Material',
              type: 'dropdown',
              choices: [{ value: 'Oak' }, { value: 'Walnut', image: 'https://x/w.png' }],
            },
          ],
        }}
        values={{}}
        onChange={onChange}
        variant=""
        onVariantChange={() => {}}
      />,
    )

    const trigger = container.querySelector<HTMLButtonElement>('[aria-haspopup="listbox"]')!
    act(() => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })

    const options = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    const oak = options.find((option) => option.textContent?.includes('Oak'))!
    const walnut = options.find((option) => option.textContent?.includes('Walnut'))!
    expect(oak.querySelector('img')).toBeNull() // object without image → colour fallback
    expect(walnut.querySelector('img')?.getAttribute('src')).toBe('https://x/w.png')

    act(() => {
      walnut.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    expect(onChange).toHaveBeenCalledWith({ material: 'Walnut' })

    unmount()
  })
})
