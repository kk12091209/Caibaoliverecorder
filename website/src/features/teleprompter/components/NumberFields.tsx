import { useEffect, useState } from 'react'
import { MAX_TIME } from '../model/teleprompter'

export function BoundedNumber({
  label,
  min,
  max,
  value,
  onChange,
  disabled,
}: {
  label: string
  min: number
  max: number
  value: number
  onChange: (value: number) => void
  disabled?: boolean
}) {
  const [text, setText] = useState(String(value))
  const [focused, setFocused] = useState(false)
  useEffect(() => {
    if (!focused) setText(String(value))
  }, [value, focused])
  return (
    <input
      aria-label={label}
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      step={1}
      value={text}
      disabled={disabled}
      onFocus={() => setFocused(true)}
      onChange={(event) => {
        const raw = event.target.value
        setText(raw)
        const number = Number(raw)
        if (raw !== '' && Number.isSafeInteger(number) && number >= min && number <= max)
          onChange(number)
      }}
      onBlur={() => {
        const number =
          text.trim() === ''
            ? value
            : Math.max(min, Math.min(max, Math.round(Number(text) || value)))
        onChange(number)
        setText(String(number))
        setFocused(false)
      }}
    />
  )
}

export function TimeField({
  label,
  value,
  onChange,
}: {
  label: string
  value: number
  onChange: (value: number) => void
}) {
  return (
    <fieldset className="tp-time-field">
      <legend>{label}</legend>
      <label>
        <BoundedNumber
          label={`${label}分钟`}
          min={0}
          max={1440}
          value={Math.floor(value / 60)}
          onChange={(minutes) => onChange(Math.min(MAX_TIME, minutes * 60 + (value % 60)))}
        />
        <span>分</span>
      </label>
      <label>
        <BoundedNumber
          label={`${label}秒`}
          min={0}
          max={59}
          value={value % 60}
          onChange={(seconds) =>
            onChange(Math.min(MAX_TIME, Math.floor(value / 60) * 60 + seconds))
          }
        />
        <span>秒</span>
      </label>
    </fieldset>
  )
}
