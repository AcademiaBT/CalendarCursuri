import { useEffect, useRef, useState } from 'react'

// Camp de ora cu afisare fixa in format 24h "HH:MM", indiferent de setarea
// de regiune/limba a browser-ului (campul nativ type="time" arata "09:00 AM"
// pe calculatoarele cu setari americane si taie textul in campuri inguste).
// Valoarea transmisa prin props/onChange este text "HH:MM" (sau "" cand e
// gol), compatibil cu ce astepta formularul de la campul nativ.
//
// Se poate scrie direct ("0930", "9:30", "9") sau alege din lista (buton
// cu iconita de ceas) - lista are ore la fiecare 30 de minute.

// ["00:00", "00:30", ..., "23:30"]
const TIME_OPTIONS = Array.from({ length: 48 }, (_, i) => {
  const h = String(Math.floor(i / 2)).padStart(2, '0')
  const m = i % 2 === 0 ? '00' : '30'
  return `${h}:${m}`
})

// "9" -> "09:00", "930" -> "09:30", "0930" -> "09:30", "9:5" -> "09:05";
// intoarce null daca textul nu e o ora valida (ex: "25:00", "10:75")
export function normalizeTimeText(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return ''
  let h
  let m
  const withColon = raw.match(/^(\d{1,2})[:.](\d{1,2})$/)
  if (withColon) {
    h = Number(withColon[1])
    m = Number(withColon[2])
  } else if (/^\d{1,2}$/.test(raw)) {
    h = Number(raw)
    m = 0
  } else if (/^\d{3,4}$/.test(raw)) {
    h = Number(raw.slice(0, raw.length - 2))
    m = Number(raw.slice(-2))
  } else {
    return null
  }
  if (h > 23 || m > 59) return null
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

export default function TimeInputRO({ value, onChange, disabled, required }) {
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const wrapperRef = useRef(null)
  const listRef = useRef(null)

  // valoarea din formular poate veni ca "HH:MM:SS" din baza de date
  const shownValue = value ? String(value).slice(0, 5) : ''

  useEffect(() => {
    setText(shownValue)
  }, [shownValue])

  // inchide lista la click in afara campului
  useEffect(() => {
    if (!open) return undefined
    function onDocClick(e) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [open])

  // la deschidere, deruleaza lista la ora curenta (sau la 09:00 daca e goala)
  useEffect(() => {
    if (!open || !listRef.current) return
    const target = TIME_OPTIONS.includes(shownValue) ? shownValue : '09:00'
    const el = listRef.current.querySelector(`[data-time="${target}"]`)
    if (el) listRef.current.scrollTop = Math.max(0, el.offsetTop - 60)
  }, [open, shownValue])

  function handleChange(e) {
    const digitsOnly = e.target.value.replace(/[^\d]/g, '').slice(0, 4)
    const formatted = digitsOnly.length > 2 ? `${digitsOnly.slice(0, 2)}:${digitsOnly.slice(2)}` : digitsOnly
    setText(formatted)
    if (digitsOnly.length === 0) {
      onChange('')
    } else if (digitsOnly.length === 4) {
      const normalized = normalizeTimeText(formatted)
      if (normalized) onChange(normalized)
    }
  }

  // la parasirea campului, completam ora scrisa pe jumatate ("9" -> "09:00")
  // sau revenim la ultima valoare valida daca ce s-a scris nu e o ora
  function handleBlur() {
    if (!text) return
    const normalized = normalizeTimeText(text)
    if (normalized) {
      setText(normalized)
      if (normalized !== shownValue) onChange(normalized)
    } else {
      setText(shownValue)
    }
  }

  function pick(time) {
    onChange(time)
    setText(time)
    setOpen(false)
  }

  return (
    <div className="time-input-ro-wrapper" ref={wrapperRef}>
      <input
        type="text"
        inputMode="numeric"
        placeholder="hh:mm"
        value={text}
        onChange={handleChange}
        onBlur={handleBlur}
        required={required}
        disabled={disabled}
        maxLength={5}
      />
      <button
        type="button"
        className="date-input-ro-icon-btn"
        onClick={() => !disabled && setOpen((o) => !o)}
        disabled={disabled}
        aria-label="Alege ora"
        title="Alege ora"
      >
        🕒
      </button>
      {open && (
        <div className="time-input-ro-list" ref={listRef} role="listbox">
          {TIME_OPTIONS.map((t) => (
            <button
              type="button"
              key={t}
              data-time={t}
              role="option"
              aria-selected={t === shownValue}
              className={`time-input-ro-option${t === shownValue ? ' selected' : ''}`}
              onClick={() => pick(t)}
            >
              {t}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
