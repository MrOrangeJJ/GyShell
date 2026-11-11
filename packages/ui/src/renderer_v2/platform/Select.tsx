import { forwardRef, type RefObject } from 'react'
import { WindowsSelect, type SelectOption, type SelectHandle } from './windows/WindowsSelect'

export interface SelectProps {
  value: string
  options: SelectOption[]
  onChange: (next: string) => void
  disabled?: boolean
  widthCh?: number
  /** Keep existing trigger look by passing the original className used on <select>. */
  className?: string
  /** Hide the chevron indicator (useful when original mac design has no visible arrow) */
  hideArrow?: boolean
  menuClassName?: string
  menuZIndex?: number
  /** hover text of the trigger; default: the selected option's label */
  title?: string
  /** what the select chooses; the trigger is then named "<ariaLabel>: <selected label>" */
  ariaLabel?: string
  /** an element around the trigger whose click toggles the select (see WindowsSelect) */
  toggleArea?: RefObject<HTMLElement | null>
}

export const Select = forwardRef<SelectHandle, SelectProps>(({
  value,
  options,
  onChange,
  disabled,
  widthCh,
  className,
  hideArrow,
  menuClassName,
  menuZIndex,
  title,
  ariaLabel,
  toggleArea
}, ref) => {
  // Note: Native <select> cannot separate trigger styling from the OS popup.
  // We use a single custom Select implementation across all platforms for consistent UI.
  return (
    <WindowsSelect
      ref={ref}
      value={value}
      options={options}
      onChange={onChange}
      disabled={disabled}
      widthCh={widthCh}
      className={className}
      hideArrow={hideArrow}
      menuClassName={menuClassName}
      menuZIndex={menuZIndex}
      title={title}
      ariaLabel={ariaLabel}
      toggleArea={toggleArea}
    />
  )
})

export type { SelectHandle }
