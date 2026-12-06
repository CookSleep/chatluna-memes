import { Combobox, Select } from '@base-ui/react'

export interface SelectOption {
  value: string
  label: string
  badge?: string
  badgeTone?: 'accent' | 'warning'
}

interface Props {
  label: string
  value: string
  options: readonly SelectOption[]
  placeholder?: string
  disabled?: boolean
  searchable?: boolean
  noMatchText?: string
  onChange(value: string): void
}

function Chevron() {
  return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m6 9 6 6 6-6" /></svg>
}

export function SelectControl({ label, value, options, placeholder, disabled, searchable, noMatchText, onChange }: Props) {
  const current = options.find((item) => item.value === value)
  const trigger = <><span>{current?.label ?? (placeholder || value)}</span><Chevron /></>
  if (searchable) {
    return <Combobox.Root<SelectOption> items={options} value={current ?? null} disabled={disabled}
      isItemEqualToValue={(a, b) => a.value === b.value}
      onValueChange={(item) => { if (item) onChange(item.value) }}>
      <Combobox.Trigger className="cm-select-control" aria-label={label || undefined}>{trigger}</Combobox.Trigger>
      <Combobox.Portal><Combobox.Positioner sideOffset={4} className="cm-theme cm-select-positioner">
        <Combobox.Popup className="cm-select-popup">
          <Combobox.Input className="cm-select-search" aria-label={label ? `搜索${label}` : '搜索'} placeholder={label ? `搜索${label}` : '搜索'} />
          <Combobox.Empty className="cm-select-empty">{noMatchText || '没有匹配项'}</Combobox.Empty>
          <Combobox.List className="cm-select-list">{(item: SelectOption) =>
            <Combobox.Item key={item.value} value={item} className="cm-select-option">
              <span>{item.label}</span>
              {item.badge && <span className={`cm-badge is-${item.badgeTone ?? 'accent'}`}>{item.badge}</span>}
            </Combobox.Item>}
          </Combobox.List>
        </Combobox.Popup>
      </Combobox.Positioner></Combobox.Portal>
    </Combobox.Root>
  }
  return <Select.Root<string> value={value} items={options} disabled={disabled}
    onValueChange={(next) => { if (next !== null) onChange(next) }}>
    <Select.Trigger className="cm-select-control" aria-label={label || undefined}>{trigger}</Select.Trigger>
    <Select.Portal><Select.Positioner alignItemWithTrigger={false} sideOffset={4} className="cm-theme cm-select-positioner">
      <Select.Popup className="cm-select-popup"><Select.List className="cm-select-list">
        {options.map((item) => <Select.Item className="cm-select-option" value={item.value} key={item.value}>
          <Select.ItemText>{item.label}</Select.ItemText>
          {item.badge && <span className={`cm-badge is-${item.badgeTone ?? 'accent'}`}>{item.badge}</span>}
        </Select.Item>)}
      </Select.List></Select.Popup>
    </Select.Positioner></Select.Portal>
  </Select.Root>
}
