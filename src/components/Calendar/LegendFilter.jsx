import { useEffect, useRef, useState } from 'react'
import { normalizeForCompare } from '../../utils/fuzzyMatch'

// Filtrul din legenda calendarului pentru modurile "Responsabil" si
// "Categorie": fiecare valoare e un element bifabil (bifat = cursurile ei se
// vad in calendar). Se adapteaza automat la numarul de valori:
//  - pana la INLINE_LIMIT valori: etichete colorate, pe un rand (ca pana acum);
//  - peste INLINE_LIMIT: un singur buton "Responsabili: X din Y", care
//    deschide un panou cu cautare - randul de sus ramane curat oricate valori
//    ar exista.
//
// Componenta nu stie nimic despre calendar: primeste valorile, ce e ascuns
// (hiddenKeys) si doua functii - onToggle(cheie) si onSetHidden(set nou).

export const INLINE_LIMIT = 8
// cate etichete "selectate" se arata langa buton, cand doar o parte din valori e bifata
const MAX_SELECTED_CHIPS = 4

export default function LegendFilter({
  label,            // "Responsabili" / "Categorii" - in textul butonului
  values,           // valorile reale (fara "TBD"), sortate
  hiddenKeys,       // Set cu cheile ascunse
  onToggle,         // (cheie) => void
  onSetHidden,      // (Set) => void
  styleFor,         // (valoare) => { bg, border, text }
  countsInView,     // { [valoare]: nr cursuri in perioada afisata }
  fadeEmpty,        // true: valorile fara cursuri in perioada afisata apar estompate
  unclarifiedKey,   // cheia pentru cursurile fara valoare (ex: responsabil TBD)
  hasUnclarified,   // exista cursuri fara valoare in perioada afisata?
  unclarifiedLabel, // text pentru intrarea "fara valoare"; lipsa = eticheta rosie "TBD" (responsabil)
  unclarifiedEmpty, // true: intrarea "fara valoare" apare estompata (niciun curs in perioada)
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const wrapperRef = useRef(null)

  // inchide panoul la click in afara lui sau la Escape
  useEffect(() => {
    if (!open) return undefined
    function onDocClick(e) {
      if (wrapperRef.current && !wrapperRef.current.contains(e.target)) setOpen(false)
    }
    function onKey(e) {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const allKeys = [...(hasUnclarified ? [unclarifiedKey] : []), ...values]
  const shownCount = allKeys.filter((k) => !hiddenKeys.has(k)).length
  const isEmptyInView = (value) => fadeEmpty && countsInView && !countsInView[value]

  const unclarifiedPill = hasUnclarified && (
    <label
      className={`legend-item legend-item-checkbox legend-pill${unclarifiedEmpty ? ' legend-pill-faded' : ''}`}
      style={{ background: '#8a94a630', borderColor: '#8a94a6' }}
      title={unclarifiedLabel ? (unclarifiedEmpty ? 'Niciun curs in perioada afisata' : undefined) : 'Fundal gri neutru, cu eticheta TBD in rosu, direct pe bara'}
    >
      <input type="checkbox" checked={!hiddenKeys.has(unclarifiedKey)} onChange={() => onToggle(unclarifiedKey)} />
      {unclarifiedLabel ? unclarifiedLabel : <span className="unclarified-badge">TBD</span>}
    </label>
  )

  // ---------- pana la INLINE_LIMIT valori: etichete pe un rand ----------
  if (values.length <= INLINE_LIMIT) {
    return (
      <>
        {unclarifiedPill}
        {values.map((value) => {
          const style = styleFor(value)
          const empty = isEmptyInView(value)
          return (
            <label
              key={value}
              className={`legend-item legend-item-checkbox legend-pill${empty ? ' legend-pill-faded' : ''}`}
              style={{ background: style.bg, borderColor: style.border, color: style.text }}
              title={empty ? 'Niciun curs in perioada afisata' : undefined}
            >
              <input type="checkbox" checked={!hiddenKeys.has(value)} onChange={() => onToggle(value)} />
              {value}
            </label>
          )
        })}
        {values.length === 0 && !hasUnclarified && (
          <span className="legend-item legend-note">Niciun curs momentan.</span>
        )}
      </>
    )
  }

  // ---------- peste INLINE_LIMIT valori: buton + panou cu cautare ----------
  const query = normalizeForCompare(search)
  const matches = (text) => !query || normalizeForCompare(text).includes(query)
  const visibleRows = [
    ...(hasUnclarified && matches(unclarifiedLabel || 'TBD neclarificat')
      ? [{ key: unclarifiedKey, text: unclarifiedLabel || 'TBD (neclarificat)', unclarified: true }]
      : []),
    ...values.filter(matches).map((v) => ({ key: v, text: v })),
  ]

  function setRowsHidden(rows, hide) {
    const next = new Set(hiddenKeys)
    rows.forEach((r) => (hide ? next.add(r.key) : next.delete(r.key)))
    onSetHidden(next)
  }

  // doar cand o parte din valori e bifata, aratam cateva etichete langa buton
  const selectedValues = values.filter((v) => !hiddenKeys.has(v))
  const showSelectedChips = shownCount < allKeys.length && selectedValues.length > 0 && selectedValues.length <= MAX_SELECTED_CHIPS

  return (
    <div className="legend-filter-wrap" ref={wrapperRef}>
      <button
        type="button"
        className="legend-filter-btn"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
      >
        {label}: {shownCount} din {allKeys.length} ▾
      </button>

      {showSelectedChips && selectedValues.map((value) => {
        const style = styleFor(value)
        return (
          <span
            key={value}
            className="legend-selected-chip"
            style={{ background: style.bg, borderColor: style.border, color: style.text }}
          >
            {value}
            <button type="button" onClick={() => onToggle(value)} aria-label={`Ascunde ${value}`}>×</button>
          </span>
        )
      })}

      {open && (
        <div className="legend-filter-panel" role="dialog" aria-label={`Filtru ${label.toLowerCase()}`}>
          <input
            type="text"
            className="legend-filter-search"
            placeholder="Cauta..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            autoFocus
          />
          <div className="legend-filter-list">
            {visibleRows.map((row) => {
              const style = row.unclarified ? { border: '#8a94a6' } : styleFor(row.key)
              const count = row.unclarified ? (unclarifiedLabel ? (unclarifiedEmpty ? 0 : null) : null) : (countsInView?.[row.key] || 0)
              return (
                <label key={row.key} className="legend-filter-row">
                  <input type="checkbox" checked={!hiddenKeys.has(row.key)} onChange={() => onToggle(row.key)} />
                  <span className="legend-filter-dot" style={{ background: style.bg || '#8a94a630', borderColor: style.border }} />
                  <span className={count === 0 && (fadeEmpty || row.unclarified) ? 'legend-filter-name faded' : 'legend-filter-name'}>{row.text}</span>
                  {count !== null && (
                    <span className="legend-filter-count">{count === 0 ? '0 aici' : count}</span>
                  )}
                </label>
              )
            })}
            {visibleRows.length === 0 && <div className="legend-filter-empty">Niciun rezultat.</div>}
          </div>
          <div className="legend-filter-footer">
            <button type="button" onClick={() => setRowsHidden(visibleRows, false)}>bifeaza tot</button>
            <button type="button" onClick={() => setRowsHidden(visibleRows, true)}>sterge tot</button>
          </div>
        </div>
      )}
    </div>
  )
}
