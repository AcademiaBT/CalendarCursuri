import { useEffect, useRef, useState } from 'react'
import * as XLSX from 'xlsx'
import { supabase } from '../../supabaseClient'
import { useAuth } from '../../contexts/AuthContext'
import useNavbarOffset from '../../hooks/useNavbarOffset'
import { normalizeForCompare } from '../../utils/fuzzyMatch'
import { roomDisplayName, parseRoomDisplay } from '../../utils/roomDisplay'
import { timesOverlap } from '../../utils/timeOverlap'
import ListGrid from './ListGrid'
import { OWNERSHIP_OPTIONS, ownershipLabel, parseOwnership } from '../../utils/roomOwnership'
import { matchHeaderToField, parseExcelDate, parseExcelTime, dateToISO, parseTrainersList, parseRoomsList, pickImportSheetName, parseCancelledFlag } from '../../utils/courseImport'

// Nume de coloana acceptate in Excel pentru randul de antet (daca exista) -
// orice alt text de pe prima coloana e tratat ca fiind chiar o valoare de
// importat, nu un antet.
const HEADER_ALIASES = ['nume', 'name', 'denumire', 'trainer', 'sala', 'responsabil', 'capacitate', 'capacity']

// compara anteturi de coloana fara sa conteze majusculele, spatiile sau
// diacriticele ("Oras" = "Oraș" = "ORAS")
const stripDiacritics = (v) => normalizeForCompare(String(v ?? '')).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
const normVal = (v) => (v === null || v === undefined ? '' : String(v).trim())

// valorile implicite ale coloanelor de tip "choice" (ex: tipul salii)
function defaultExtraFor(columns) {
  return Object.fromEntries(columns.filter((c) => c.type === 'choice').map((c) => [c.key, c.defaultValue]))
}

function ListManager({ title, table, extraColumns = [], importHint }) {
  const [items, setItems] = useState([])
  const [name, setName] = useState('')
  const [extra, setExtra] = useState(() => defaultExtraFor(extraColumns))
  const [error, setError] = useState('')
  const [importing, setImporting] = useState(false)
  const [importResult, setImportResult] = useState('')
  const fileInputRef = useRef(null)
  // modul "Editare rapida" (grila, stil Excel) - vezi ListGrid.jsx
  const [gridMode, setGridMode] = useState(false)
  // id-ul randului aflat in editare (nume/coloane extra) - null = niciunul
  const [editingId, setEditingId] = useState(null)
  const [editDraft, setEditDraft] = useState({ name: '', extra: {} })

  async function load() {
    const { data, error } = await supabase.from(table).select('*').order('name')
    if (error) setError(error.message)
    else setItems(data || [])
  }

  useEffect(() => { load() }, [])

  async function addItem(e) {
    e.preventDefault()
    setError('')
    if (!name.trim()) return
    const { error } = await supabase.from(table).insert({ name: name.trim(), ...extra })
    if (error) setError(error.message)
    else {
      setName('')
      setExtra(defaultExtraFor(extraColumns))
      load()
    }
  }

  async function toggleActive(item) {
    await supabase.from(table).update({ active: !item.active }).eq('id', item.id)
    load()
  }

  async function removeItem(item) {
    if (!confirm(`Stergi "${item.name}"?`)) return
    const { error } = await supabase.from(table).delete().eq('id', item.id)
    if (error) setError(error.message)
    else load()
  }

  // Editare inline nume (+ coloane extra, ex: oras/capacitate la sali).
  // La traineri/responsabili, doar aceasta lista se schimba - cursurile deja
  // salvate raman cu numele vechi (istoricul e text, nu legatura catre acest
  // rand - decizie intentionata). EXCEPTIE: la SALI, schimbarea numelui sau
  // a orasului se propaga automat si in cursurile existente (trigger in
  // baza de date, vezi sync_room_rename din schema.sql) - identitatea unei
  // sali pe curs e "Nume (Oras)", iar verificarea de suprapunere si
  // vizualizarea "Disponibilitate" depind de potrivirea exacta a textului.
  function startEdit(item) {
    setEditingId(item.id)
    setEditDraft({
      name: item.name,
      extra: Object.fromEntries(extraColumns.map((c) => [c.key, item[c.key] ?? ''])),
    })
    setError('')
  }
  function cancelEdit() {
    setEditingId(null)
  }
  async function saveEdit(item) {
    if (!editDraft.name.trim()) return
    const payload = { name: editDraft.name.trim() }
    for (const col of extraColumns) {
      const raw = editDraft.extra[col.key]
      if (col.type === 'choice') payload[col.key] = raw || col.defaultValue
      else payload[col.key] = raw === '' || raw === undefined ? null : (col.type === 'number' ? Number(raw) : raw)
    }
    const { error } = await supabase.from(table).update(payload).eq('id', item.id)
    if (error) setError(error.message)
    else {
      setEditingId(null)
      load()
    }
  }
  function handleEditKeyDown(e, item) {
    if (e.key === 'Enter') { e.preventDefault(); saveEdit(item) }
    if (e.key === 'Escape') cancelEdit()
  }

  // Export: lista curenta, cu o coloana ID pe fiecare rand. O modifici in Excel
  // (de exemplu completezi orasul la zeci de sali deodata), apoi o reincarci
  // cu "Importa din Excel" - randurile cu ID se actualizeaza, cele fara ID se
  // adauga. NU modifica coloana ID, ea leaga randul din fisier de cel din lista.
  function exportToExcel() {
    const headers = ['ID', 'Nume', ...extraColumns.map((c) => c.label), 'Activ']
    const data = items.map((it) => [
      it.id,
      it.name,
      ...extraColumns.map((c) => (c.type === 'choice' ? ownershipLabel(it[c.key]) : (it[c.key] ?? ''))),
      it.active ? 'da' : 'nu',
    ])
    const sheet = XLSX.utils.aoa_to_sheet([headers, ...data])
    sheet['!cols'] = [{ wch: 38 }, { wch: 32 }, ...extraColumns.map(() => ({ wch: 18 })), { wch: 8 }]
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, sheet, title.slice(0, 31))
    XLSX.writeFile(workbook, `${table}-${new Date().toISOString().slice(0, 10)}.xlsx`)
  }

  // Import in mod "actualizare" (fisier exportat, cu coloana ID). Coloanele se
  // recunosc dupa antet, nu dupa pozitie. Fiecare rand cu ID: se compara cu ce
  // e acum in lista si se actualizeaza DOAR ce s-a schimbat; fiecare rand fara
  // ID: se adauga. Randurile cu probleme (nume lipsa, ID necunoscut, duplicat)
  // sunt sarite si raportate, restul se aplica.
  async function importWithIds(sheetRows, headerIndex) {
    const header = sheetRows[headerIndex].map(stripDiacritics)
    const colOf = (label) => header.indexOf(stripDiacritics(label))
    const idCol = header.indexOf('id')
    const nameCol = ['nume', 'name', 'denumire'].map((l) => header.indexOf(l)).find((i) => i >= 0) ?? -1
    if (nameCol < 0) throw new Error('Nu gasesc coloana "Nume" in fisier.')
    const extraIdx = extraColumns.map((c) => colOf(c.label))
    const activeIdx = colOf('Activ')
    const hasCity = extraColumns.some((c) => c.key === 'city')
    const keyOf = (rec) => normalizeForCompare(rec.name) + (hasCity ? '|' + normalizeForCompare(rec.city || '') : '')

    const { data: current, error: loadErr } = await supabase.from(table).select('*')
    if (loadErr) throw loadErr
    const byId = new Map((current || []).map((it) => [it.id, it]))

    const updates = []
    const inserts = []
    const problems = []
    let unchanged = 0

    for (let i = headerIndex + 1; i < sheetRows.length; i++) {
      const row = sheetRows[i]
      const rowNo = i + 1
      if (row.every((c) => normVal(c) === '')) continue

      const id = idCol >= 0 ? normVal(row[idCol]) : ''
      const name = normVal(row[nameCol])
      if (!name) { problems.push(`randul ${rowNo}: numele lipseste`); continue }

      const parsed = {}
      let rowProblem = ''
      extraColumns.forEach((c, k) => {
        if (extraIdx[k] < 0) return // coloana lipseste din fisier - nu o atingem
        const raw = normVal(row[extraIdx[k]])
        if (c.type === 'choice') {
          // ex: tipul salii - celula goala = nu schimbam (coloana nu poate fi nula)
          if (raw === '') return
          const value = parseOwnership(raw)
          if (value === null) { rowProblem = `${c.label} trebuie sa fie Proprie sau Externa`; return }
          parsed[c.key] = value
          return
        }
        if (raw === '') { parsed[c.key] = null; return }
        if (c.type === 'number') {
          if (!/^\d+$/.test(raw)) { rowProblem = `${c.label} trebuie sa fie un numar intreg`; return }
          parsed[c.key] = Number(raw)
        } else {
          parsed[c.key] = raw
        }
      })
      if (rowProblem) { problems.push(`randul ${rowNo}: ${rowProblem}`); continue }

      let active
      if (activeIdx >= 0) {
        const raw = normalizeForCompare(normVal(row[activeIdx]))
        if (['da', 'true', '1', 'activ', 'x', 'yes'].includes(raw)) active = true
        else if (['nu', 'false', '0', 'inactiv', 'no'].includes(raw)) active = false
      }

      if (id) {
        const existing = byId.get(id)
        if (!existing) { problems.push(`randul ${rowNo}: ID necunoscut (nu modifica coloana ID)`); continue }
        const payload = {}
        if (name !== normVal(existing.name)) payload.name = name
        for (const c of extraColumns) {
          if (!(c.key in parsed)) continue
          if (normVal(parsed[c.key]) !== normVal(existing[c.key])) payload[c.key] = parsed[c.key]
        }
        if (active !== undefined && active !== existing.active) payload.active = active
        if (Object.keys(payload).length === 0) { unchanged++; continue }
        updates.push({ id, payload, rowNo, existing })
      } else {
        inserts.push({ record: { name, ...parsed, ...(active !== undefined ? { active } : {}) }, rowNo })
      }
    }

    // duplicate in starea FINALA (dupa aplicarea modificarilor) - sarim doar
    // randurile atinse de import, nu cele existente pe care nu le-ai schimbat
    const updatedIds = new Set(updates.map((u) => u.id))
    const finalEntries = []
    for (const it of current || []) if (!updatedIds.has(it.id)) finalEntries.push({ key: keyOf(it), ref: null })
    updates.forEach((u) => finalEntries.push({ key: keyOf({ ...u.existing, ...u.payload }), ref: u }))
    inserts.forEach((n) => finalEntries.push({ key: keyOf(n.record), ref: n }))
    const counts = new Map()
    finalEntries.forEach((e) => counts.set(e.key, (counts.get(e.key) || 0) + 1))
    const clashing = new Set(finalEntries.filter((e) => e.ref && counts.get(e.key) > 1).map((e) => e.ref))
    clashing.forEach((ref) => problems.push(`randul ${ref.rowNo}: duplicat (acelasi nume${hasCity ? ' si oras' : ''} exista deja)`))

    let updated = 0
    let inserted = 0
    // secvential - la sali, fiecare modificare ruleaza un trigger care actualizeaza cursurile
    for (const u of updates.filter((x) => !clashing.has(x))) {
      const { error } = await supabase.from(table).update(u.payload).eq('id', u.id)
      if (error) problems.push(`randul ${u.rowNo}: ${error.message}`)
      else updated++
    }
    for (const n of inserts.filter((x) => !clashing.has(x))) {
      const { error } = await supabase.from(table).insert(n.record)
      if (error) problems.push(`randul ${n.rowNo}: ${error.message}`)
      else inserted++
    }

    setImportResult(`Import cu ID: ${updated} actualizate, ${inserted} adaugate, ${unchanged} neschimbate.`)
    if (problems.length > 0) {
      setError(`${problems.length} randuri sarite: ${problems.slice(0, 8).join('; ')}${problems.length > 8 ? '; ...' : ''}`)
    }
    load()
  }

  // Import dintr-un fisier Excel: prima coloana din prima foaie = nume, iar
  // urmatoarele = coloanele extra ale listei, in ordinea din tabel (oras,
  // capacitate la Sali; companie la Traineri).
  // Randul de antet (ex: "Nume"/"Sala"/"Capacitate") e detectat si ignorat
  // automat. Numele duplicate (dupa cele deja existente) sunt sarite, nu
  // dau eroare.
  async function handleImportFile(e) {
    const file = e.target.files?.[0]
    if (!file) return
    setImporting(true)
    setError('')
    setImportResult('')

    try {
      const buffer = await file.arrayBuffer()
      const workbook = XLSX.read(buffer, { type: 'array' })
      const firstSheet = workbook.Sheets[workbook.SheetNames[0]]
      const rows = XLSX.utils.sheet_to_json(firstSheet, { header: 1, defval: '' })

      // fisier exportat din aceasta lista (are coloana "ID") -> mod ACTUALIZARE:
      // randurile cu ID se actualizeaza, cele fara ID se adauga ca noi
      const headerIndex = rows.findIndex((r) => r.some((c) => normVal(c) !== ''))
      if (headerIndex >= 0 && rows[headerIndex].map(stripDiacritics).includes('id')) {
        await importWithIds(rows, headerIndex)
        return
      }

      // coloanele fisierului: prima = nume, urmatoarele = coloanele extra ale
      // listei, in ordinea in care apar in tabel (ex: la Sali -> oras, capacitate;
      // la Traineri -> companie)
      const hasCity = extraColumns.some((c) => c.key === 'city')
      // identitatea unui rand: la sali, nume + oras (pot exista doua sali cu
      // acelasi nume, in orase diferite); la restul, doar numele
      const keyOf = (rec) => normalizeForCompare(rec.name) + (hasCity ? '|' + normalizeForCompare(rec.city || '') : '')
      const seen = new Map() // cheie -> row de inserat

      for (const row of rows) {
        const rawName = row[0]
        if (rawName === undefined || rawName === null) continue
        const name = String(rawName).trim()
        if (!name) continue
        if (HEADER_ALIASES.includes(name.toLowerCase())) continue // sare randul de antet

        const record = { name }
        extraColumns.forEach((col, i) => {
          const raw = row[i + 1]
          if (raw === undefined || raw === null || String(raw).trim() === '') return
          if (col.type === 'choice') {
            // text nerecunoscut -> ramane valoarea implicita din baza (Externa)
            const value = parseOwnership(raw)
            if (value) record[col.key] = value
            return
          }
          if (col.type === 'number') {
            const n = Number(raw)
            if (!Number.isNaN(n)) record[col.key] = n
          } else {
            record[col.key] = String(raw).trim()
          }
        })
        seen.set(keyOf(record), record)
      }

      const toInsert = [...seen.values()]

      if (toInsert.length === 0) {
        setError('Nu am gasit niciun nume valid in fisier (prima coloana, prima foaie).')
      } else {
        // sarim peste ce exista deja (nu dam eroare) - verificam noi, nu prin
        // upsert pe "name": la sali unicitatea e pe nume + oras, nu doar nume
        const { data: current, error: loadErr } = await supabase.from(table).select('*')
        if (loadErr) throw loadErr
        const existingKeys = new Set((current || []).map(keyOf))
        const fresh = toInsert.filter((rec) => !existingKeys.has(keyOf(rec)))
        if (fresh.length === 0) {
          setImportResult(`Nimic de adaugat: toate cele ${toInsert.length} din fisier existau deja.`)
        } else {
          const { data, error } = await supabase.from(table).insert(fresh).select()
          if (error) throw error
          setImportResult(`Import reusit: ${data?.length ?? 0} adaugate din ${toInsert.length} gasite in fisier (restul existau deja).`)
          load()
        }
      }
    } catch (err) {
      setError('Eroare la citirea fisierului: ' + (err.message || 'format neasteptat. Foloseste un fisier .xlsx sau .csv.'))
    } finally {
      setImporting(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  return (
    <div className="admin-section">
      <h3>{title}</h3>
      <p className="admin-hint">
        {table === 'rooms'
          ? 'Schimbarea numelui sau a orasului unei sali se propaga automat si in cursurile existente (pe curs, sala apare ca "Nume (Oras)").'
          : 'Redenumirea afecteaza doar ce alegi de acum incolo in formularul de curs - cursurile deja salvate raman cu numele vechi, neschimbate (istoricul e text, nu legatura catre acest rand).'}
      </p>
      {error && <div className="auth-error">{error}</div>}
      {importResult && <div className="auth-info">{importResult}</div>}

      {gridMode ? (
        <ListGrid
          table={table}
          extraColumns={extraColumns}
          items={items}
          onSaved={load}
          onClose={() => { setGridMode(false); load() }}
        />
      ) : (
      <>
      <form className="admin-add-form" onSubmit={addItem}>
        <input placeholder="Nume" value={name} onChange={(e) => setName(e.target.value)} required />
        {extraColumns.map((col) => (col.type === 'choice' ? (
          <select
            key={col.key}
            aria-label={col.label}
            title={col.label}
            value={extra[col.key] || col.defaultValue}
            onChange={(e) => setExtra((x) => ({ ...x, [col.key]: e.target.value }))}
          >
            {OWNERSHIP_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        ) : (
          <input
            key={col.key}
            type={col.type || 'text'}
            placeholder={col.label}
            value={extra[col.key] || ''}
            onChange={(e) => setExtra((x) => ({ ...x, [col.key]: e.target.value }))}
          />
        )))}
        <button type="submit">Adauga</button>
      </form>

      <div className="admin-import-row">
        <label className="secondary-btn admin-import-label">
          {importing ? 'Se importa...' : 'Importa din Excel'}
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.xls,.csv"
            onChange={handleImportFile}
            disabled={importing}
            style={{ display: 'none' }}
          />
        </label>
        <button type="button" className="secondary-btn" onClick={exportToExcel} disabled={items.length === 0}>
          Exporta in Excel
        </button>
        <button type="button" onClick={() => { setError(''); setImportResult(''); setGridMode(true) }}>
          Editare rapida (grila)
        </button>
        <span className="admin-hint admin-import-hint">
          {importHint || 'Fisier cu o coloana de nume (prima foaie, prima coloana). Randul de antet, daca exista, e ignorat automat.'}
          {' '}Pentru modificari in masa: exporta lista, modific-o in Excel (nu schimba coloana ID) si reincarc-o aici -
          randurile cu ID se actualizeaza, cele fara ID se adauga.
        </span>
      </div>

      <table className="admin-table">
        <thead>
          <tr>
            <th>Nume</th>
            {extraColumns.map((c) => <th key={c.key}>{c.label}</th>)}
            <th>Activ</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id} className={item.active ? '' : 'row-inactive'}>
              {editingId === item.id ? (
                <>
                  <td>
                    <input
                      value={editDraft.name}
                      onChange={(e) => setEditDraft((d) => ({ ...d, name: e.target.value }))}
                      onKeyDown={(e) => handleEditKeyDown(e, item)}
                      autoFocus
                    />
                  </td>
                  {extraColumns.map((c) => (
                    <td key={c.key}>
                      {c.type === 'choice' ? (
                        <select
                          value={editDraft.extra[c.key] || c.defaultValue}
                          onChange={(e) => setEditDraft((d) => ({ ...d, extra: { ...d.extra, [c.key]: e.target.value } }))}
                          onKeyDown={(e) => handleEditKeyDown(e, item)}
                        >
                          {OWNERSHIP_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                        </select>
                      ) : (
                        <input
                          type={c.type || 'text'}
                          value={editDraft.extra[c.key] ?? ''}
                          onChange={(e) => setEditDraft((d) => ({ ...d, extra: { ...d.extra, [c.key]: e.target.value } }))}
                          onKeyDown={(e) => handleEditKeyDown(e, item)}
                        />
                      )}
                    </td>
                  ))}
                  <td>
                    <input type="checkbox" checked={item.active} onChange={() => toggleActive(item)} />
                  </td>
                  <td>
                    <button type="button" className="link-btn" onClick={() => saveEdit(item)}>salveaza</button>
                    {' · '}
                    <button type="button" className="link-btn" onClick={cancelEdit}>anuleaza</button>
                  </td>
                </>
              ) : (
                <>
                  <td>{item.name}</td>
                  {extraColumns.map((c) => <td key={c.key}>{c.type === 'choice' ? ownershipLabel(item[c.key]) : (item[c.key] ?? '-')}</td>)}
                  <td>
                    <input type="checkbox" checked={item.active} onChange={() => toggleActive(item)} />
                  </td>
                  <td>
                    <button type="button" className="link-btn" onClick={() => startEdit(item)}>editeaza</button>
                    {' · '}
                    <button type="button" className="link-btn danger-text" onClick={() => removeItem(item)}>sterge</button>
                  </td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      </>
      )}
    </div>
  )
}

// Listeaza toti userii inregistrati (tabelul "profiles", creat automat de
// Supabase la fiecare cont nou) si lasa adminul sa editeze central, pentru
// fiecare: rolul, si mai ales corespondenta cu lista "Responsabili" - ce
// nume din acea lista apartine userului respectiv (folosita pentru alerta
// TBD personalizata: la logare, userul e atentionat daca EL, ca responsabil,
// are cursuri apropiate cu trainer/sala inca nedecise). Userii nu se pot
// crea de aici - raman creati manual din Supabase (fara inregistrare din
// aplicatie), asa cum e stabilit deja.
function UsersManager() {
  const { user: currentUser } = useAuth()
  const [items, setItems] = useState([])
  const [responsibleOptions, setResponsibleOptions] = useState([])
  const [error, setError] = useState('')

  async function load() {
    const { data, error } = await supabase.from('profiles').select('*').order('email')
    if (error) setError(error.message)
    else setItems(data || [])
  }

  useEffect(() => {
    load()
    supabase
      .from('responsible_persons')
      .select('*')
      .eq('active', true)
      .order('name')
      .then(({ data }) => setResponsibleOptions(data || []))
  }, [])

  async function saveField(id, field, value) {
    setError('')
    const { error } = await supabase.from('profiles').update({ [field]: value }).eq('id', id)
    if (error) setError(error.message)
    else load()
  }

  // userul poate fi legat de mai multi responsabili deodata (ex: cineva
  // care acopera si rolul altcuiva) - bifarea/debifarea unui nume actualizeaza
  // direct lista din baza de date
  function toggleResponsibleName(item, name) {
    const current = item.responsible_names || []
    const next = current.includes(name) ? current.filter((n) => n !== name) : [...current, name]
    saveField(item.id, 'responsible_names', next)
  }

  function handleRoleChange(item, newRole) {
    if (item.id === currentUser?.id && newRole !== 'admin') {
      if (!confirm('Iti retragi singur rolul de admin. Nu vei mai putea reveni aici fara ajutorul altui admin. Esti sigur?')) return
    }
    saveField(item.id, 'role', newRole)
  }

  return (
    <div className="admin-section">
      <h3>Useri</h3>
      <p className="admin-hint">
        Userii se creeaza in continuare manual, din Supabase (fara inregistrare din
        aplicatie). Aici legi fiecare user de numele lui din lista "Responsabili" de mai
        jos - astfel, la logare, alerta TBD ii arata userului cursurile unde EL e
        responsabilul si mai are trainer sau sala nedecise.
      </p>
      {error && <div className="auth-error">{error}</div>}

      <table className="admin-table">
        <thead>
          <tr>
            <th>Email</th>
            <th>Rol</th>
            <th>Responsabili corespunzatori</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.id}>
              <td>{item.email}</td>
              <td>
                <select value={item.role} onChange={(e) => handleRoleChange(item, e.target.value)}>
                  <option value="user">user</option>
                  <option value="admin">admin</option>
                </select>
              </td>
              <td>
                {responsibleOptions.length === 0 ? (
                  <span className="admin-hint">Niciun responsabil activ in lista.</span>
                ) : (
                  <div className="user-responsible-checks">
                    {responsibleOptions.map((r) => (
                      <label key={r.id} className="user-responsible-check">
                        <input
                          type="checkbox"
                          checked={(item.responsible_names || []).includes(r.name)}
                          onChange={() => toggleResponsibleName(item, r.name)}
                        />
                        {r.name}
                      </label>
                    ))}
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function BackupSettingsPanel({ onDirtyChange }) {
  const [settings, setSettings] = useState(null)
  const [frequency, setFrequency] = useState('weekly')
  const [emails, setEmails] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [error, setError] = useState('')
  const { height: navbarHeight } = useNavbarOffset()

  async function load() {
    const { data, error } = await supabase.from('backup_settings').select('*').eq('id', 1).single()
    if (error) setError(error.message)
    else {
      setSettings(data)
      setFrequency(data.frequency)
      setEmails(data.recipient_emails || '')
    }
  }

  useEffect(() => { load() }, [])

  async function handleSave() {
    setSaving(true)
    setError('')
    const { error } = await supabase
      .from('backup_settings')
      .update({ frequency, recipient_emails: emails.trim(), updated_at: new Date().toISOString() })
      .eq('id', 1)
    setSaving(false)
    if (error) setError(error.message)
    else {
      setSaved(true)
      setDirty(false)
      onDirtyChange?.(false)
      load()
    }
  }

  function handleDiscard() {
    if (settings) {
      setFrequency(settings.frequency)
      setEmails(settings.recipient_emails || '')
    }
    setError('')
    setSaved(false)
    setDirty(false)
    onDirtyChange?.(false)
  }

  function markDirty() {
    setSaved(false)
    setDirty(true)
    onDirtyChange?.(true)
  }

  return (
    <div className="admin-section">
      <h3>Backup automat (export xlsx pe email)</h3>
      <p className="admin-hint">
        Trimite periodic, automat, tot calendarul de cursuri, ca fisier Excel, la adresa
        (adresele) de mai jos. Necesita o configurare unica in GitHub (secretele Brevo) —
        vezi README-ul proiectului, sectiunea "Backup automat".
      </p>

      {error && <div className="auth-error">{error}</div>}

      <label className="settings-checkbox-row" style={{ display: 'block', marginBottom: 10 }}>
        Frecventa
        <select value={frequency} onChange={(e) => { setFrequency(e.target.value); markDirty() }} style={{ marginLeft: 10 }}>
          <option value="daily">Zilnic</option>
          <option value="weekly">Saptamanal</option>
          <option value="monthly">Lunar</option>
          <option value="disabled">Fara backup (dezactivat)</option>
        </select>
      </label>

      <label style={{ display: 'block', marginBottom: 10 }}>
        <div className="admin-hint" style={{ marginBottom: 4 }}>Adresa (sau adrese, separate prin virgula)</div>
        <input
          style={{ width: '100%', maxWidth: 420 }}
          placeholder="ex: costin.muresan@yahoo.com, altcineva@exemplu.com"
          value={emails}
          onChange={(e) => { setEmails(e.target.value); markDirty() }}
        />
      </label>

      {settings?.last_sent_at && (
        <p className="admin-hint">
          Ultimul backup trimis: {new Date(settings.last_sent_at).toLocaleString('ro-RO')}
        </p>
      )}

      <div className="modal-actions">
        <div className="spacer" />
        {saved && <span className="auth-info" style={{ marginRight: 10 }}>Salvat</span>}
        {dirty && (
          <button className="secondary-btn" onClick={handleDiscard} disabled={saving}>Renunta la modificari</button>
        )}
        <button onClick={handleSave} disabled={saving}>{saving ? 'Se salveaza...' : 'Salveaza'}</button>
      </div>

      {dirty && (
        <div className="floating-save-bar" style={{ top: navbarHeight }}>
          <span>Ai modificari nesalvate</span>
          <div className="floating-save-bar-actions">
            <button className="floating-discard-btn" onClick={handleDiscard} disabled={saving}>Renunta la modificari</button>
            <button onClick={handleSave} disabled={saving}>{saving ? 'Se salveaza...' : 'Salveaza'}</button>
          </div>
        </div>
      )}
    </div>
  )
}

// Import in bloc de cursuri dintr-un fisier Excel - spre deosebire de
// ListManager (import simplu, o coloana), aici fiecare rand devine un curs
// intreg, trecut prin ACELEASI reguli ca la adaugarea manuala: trainer/sala/
// responsabil necunoscute se creeaza automat, iar suprapunerile de sala/
// trainer sunt respinse (nu opresc tot importul - doar randul respectiv).
// Randurile se trimit UNUL CATE UNUL (nu toate deodata), ca un rand cu
// probleme sa nu blocheze restul, si ca sa putem raporta exact ce a mers.
function ImportCoursesPanel() {
  const { user } = useAuth()
  const fileInputRef = useRef(null)
  const [importing, setImporting] = useState(false)
  const [progress, setProgress] = useState(null) // { done, total } | null
  const [results, setResults] = useState(null) // { successCount, failures: [{row, reason}] } | null
  // randurile respinse SPECIFIC din cauza unei suprapuneri (sala sau
  // trainer) - separat de "failures" (care include si alte motive de
  // respingere, ex: lipseste denumirea) - doar acestea au sens exportate
  // impreuna cu numele/data cursului existent peste care se suprapun
  const [conflictRows, setConflictRows] = useState([])

  // "ZZ/LL/AAAA" din "AAAA-LL-ZZ" (Supabase) - ca exportul sa arate exact ca
  // formatul asteptat la reimport, nu formatul intern de baza de date
  function isoToDMY(iso) {
    if (!iso) return ''
    const [y, m, d] = iso.split('-')
    return `${d}/${m}/${y}`
  }

  // exportul randurilor respinse din cauza de suprapunere - acelasi format
  // (coloane) ca modelul de import, plus doua coloane noi cu cursul
  // existent peste care se suprapunea randul respins, ca sa poata fi
  // corectat rapid (schimbi data/sala/trainer) si reincarcat
  function downloadConflictRows() {
    const headers = [
      'Denumire curs', 'Data start', 'Data sfarsit', 'Ora start', 'Ora sfarsit',
      'Tip curs', 'Trainer', 'Sala', 'Responsabil', 'Grup participanti',
      'Nr participanti', 'Categorie', 'Public tinta', 'Mail invitare', 'Catering', 'Observatii',
      'Curs existent (suprapunere)', 'Data start curs existent',
    ]
    const data = conflictRows.map((r) => [
      r.name, r.startDMY, r.endDMY, r.startTime, r.endTime,
      r.courseType, r.trainers, r.room, r.responsible,
      r.participantsGroup, r.participantsCount, r.courseArea, r.targetAudience,
      r.inviteMail, r.catering, r.notes,
      r.conflictName, r.conflictStartDMY,
    ])
    const sheet = XLSX.utils.aoa_to_sheet([headers, ...data])
    sheet['!cols'] = headers.map(() => ({ wch: 18 }))
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, sheet, 'Suprapuneri')
    XLSX.writeFile(workbook, `randuri-respinse-suprapuneri-${new Date().toISOString().slice(0, 10)}.xlsx`)
  }

  function downloadTemplate() {
    const headers = [
      'Denumire curs', 'Data start', 'Data sfarsit', 'Ora start', 'Ora sfarsit',
      'Tip curs', 'Trainer', 'Sala', 'Responsabil', 'Grup participanti',
      'Nr participanti', 'Categorie', 'Public tinta', 'Mail invitare', 'Catering', 'Observatii',
    ]
    const example = [
      'Curs exemplu', '01/09/2026', '01/09/2026', '09:00', '17:00',
      'live', 'Ion Popescu, Maria Ionescu', 'TBD', 'TBD', '', '', '', '', '', '', '',
    ]
    const sheet = XLSX.utils.aoa_to_sheet([headers, example])
    sheet['!cols'] = headers.map(() => ({ wch: 18 }))
    const workbook = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(workbook, sheet, 'Cursuri')
    XLSX.writeFile(workbook, 'model-import-cursuri.xlsx')
  }

  // gaseste (potrivire dupa normalizare) sau creeaza automat un nume nou in
  // lista respectiva (Traineri/Sali/Responsabili) - "cache" e lista deja
  // incarcata o singura data la inceputul importului, actualizata pe masura
  // ce se creeaza nume noi, ca sa nu interogam baza de date la fiecare rand
  async function ensureListValue(table, cache, rawValue) {
    const value = (rawValue ?? '').toString().trim()
    if (!value || value.toUpperCase() === 'TBD') return 'TBD'
    const norm = normalizeForCompare(value)
    const existing = cache.find((item) => normalizeForCompare(item.name) === norm)
    if (existing) return existing.name
    const { data, error } = await supabase.from(table).insert({ name: value, active: true }).select().single()
    if (error) throw new Error(`nu am putut adauga "${value}" in lista: ${error.message}`)
    cache.push(data)
    return data.name
  }

  // varianta pentru sali - identitatea reala e "Nume (Oras)" (pot exista
  // doua sali cu acelasi nume, in orase diferite), nu doar numele simplu.
  async function ensureRoomValue(cache, rawValue) {
    const value = (rawValue ?? '').toString().trim()
    if (!value || value.toUpperCase() === 'TBD') return 'TBD'
    const norm = normalizeForCompare(value)
    const existing = cache.find((item) => normalizeForCompare(roomDisplayName(item)) === norm)
    if (existing) return roomDisplayName(existing)
    const { name, city } = parseRoomDisplay(value)
    const { data, error } = await supabase.from('rooms').insert({ name, city, active: true }).select().single()
    if (error) throw new Error(`nu am putut adauga "${value}" in lista de sali: ${error.message}`)
    cache.push(data)
    return roomDisplayName(data)
  }

  // varianta pentru lista de sali (cursuri cu multi participanti, care nu
  // incap intr-o singura sala) - semnaleaza conflict daca ORICARE dintre
  // salile randului e deja rezervata in acel interval. "Online" e exclusa,
  // la fel ca "TBD".
  async function findRoomsConflict(roomNames, startDate, endDate, startTime, endTime) {
    const real = (roomNames || []).filter((r) => r && r !== 'TBD' && r !== 'Online')
    if (real.length === 0) return null
    const { data, error } = await supabase
      .from('courses')
      .select('id, name, start_date, end_date, start_time, end_time')
      .overlaps('rooms', real)
      .eq('cancelled', false)
      .lte('start_date', endDate)
      .gte('end_date', startDate)
    if (error) throw new Error(error.message)
    // filtrul de mai sus e doar pe DATA - doua cursuri in aceeasi zi, dar cu
    // ore care nu se intersecteaza (ex: unul se termina 12:59, altul incepe
    // 13:00), NU sunt un conflict real. Verificam si ora, la fel ca la
    // adaugarea manuala a unui curs.
    return (data || []).find((c) => timesOverlap(startTime, endTime, c.start_time, c.end_time)) || null
  }

  // varianta pentru lista de traineri (co-facilitare) - semnaleaza conflict
  // daca ORICARE dintre trainerii randului e deja programat in acel interval
  async function findTrainersConflict(trainerNames, startDate, endDate, startTime, endTime) {
    const real = (trainerNames || []).filter((t) => t && t !== 'TBD')
    if (real.length === 0) return null
    const { data, error } = await supabase
      .from('courses')
      .select('id, name, start_date, end_date, start_time, end_time')
      .overlaps('trainers', real)
      .eq('cancelled', false)
      .lte('start_date', endDate)
      .gte('end_date', startDate)
    if (error) throw new Error(error.message)
    return (data || []).find((c) => timesOverlap(startTime, endTime, c.start_time, c.end_time)) || null
  }

  async function handleFile(e) {
    const file = e.target.files[0]
    if (!file) return
    setImporting(true)
    setResults(null)
    setConflictRows([])
    setProgress(null)

    try {
      const buffer = await file.arrayBuffer()
      // FARA cellDates:true - citim celulele de tip data ca NUMERE SERIALE
      // brute (cum le stocheaza Excel intern), nu ca obiecte Date. E mai
      // sigur: un numar e un numar, fara nicio ambiguitate de fus orar.
      // Obiectele Date construite de xlsx (cu cellDates:true) s-au dovedit,
      // in practica, sa NU se comporte cum descrie documentatia oficiala pe
      // acest fisier - alunecau cu o zi in urma, indiferent de reparatiile
      // incercate pe partea de citire (UTC sau locala). Ocolim complet
      // problema, lucrand doar cu numere.
      const workbook = XLSX.read(buffer, { type: 'array' })
      // un fisier de backup are doua foi - o folosim pe cea numita "Import"
      const sheet = workbook.Sheets[pickImportSheetName(workbook.SheetNames)]
      const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' })

      if (rows.length < 2) {
        setResults({ successCount: 0, failures: [{ row: '-', reason: 'Fisierul nu are randuri de date sub antet.' }] })
        return
      }

      const headerRow = rows[0]
      const fieldByColumn = headerRow.map((h) => matchHeaderToField(h))
      const dataRows = rows.slice(1).filter((r) => r.some((cell) => cell !== '' && cell != null))

      // listele existente, incarcate o singura data (nu cate una per rand)
      const [{ data: trainersData }, { data: roomsData }, { data: respData }] = await Promise.all([
        supabase.from('trainers').select('*'),
        supabase.from('rooms').select('*'),
        supabase.from('responsible_persons').select('*'),
      ])
      const trainersCache = trainersData || []
      const roomsCache = roomsData || []
      const respCache = respData || []

      const failures = []
      const conflictRowsLocal = []
      let successCount = 0

      for (let i = 0; i < dataRows.length; i++) {
        setProgress({ done: i, total: dataRows.length })
        const rawRow = dataRows[i]
        const excelRowNumber = rows.indexOf(rawRow) + 1 // +1: randul 1 din Excel e antetul

        const record = {}
        headerRow.forEach((h, idx) => {
          const field = fieldByColumn[idx]
          if (field) record[field] = rawRow[idx]
        })

        // declarate aici (nu cu const, inauntrul try-ului de mai jos) ca sa
        // fie vizibile si in catch - un bloc try/catch are scop-uri separate
        // in JavaScript, "catch" nu vede variabilele declarate in "try"
        let startDateIso, endDateIso, startTime, endTime, courseType
        let trainerNames = [], roomNames = [], responsibleName

        try {
          if (!record.name || !String(record.name).trim()) throw new Error('lipseste denumirea cursului')

          const startDateObj = parseExcelDate(record.start_date)
          if (!startDateObj) throw new Error('data de start lipseste sau nu e recunoscuta (foloseste ZZ/LL/AAAA)')
          const endDateObj = parseExcelDate(record.end_date) || startDateObj
          if (endDateObj < startDateObj) throw new Error('data de sfarsit e inainte de data de start')

          startDateIso = dateToISO(startDateObj)
          endDateIso = dateToISO(endDateObj)
          startTime = parseExcelTime(record.start_time) || '09:00'
          endTime = parseExcelTime(record.end_time) || '17:00'
          // pe aceeasi zi, ora de sfarsit nu poate fi inainte de ora de
          // start - altfel intervalul calculat in baza de date e invers, si
          // Postgres respinge cu un mesaj tehnic ("range lower bound..."),
          // nu unul inteligibil. Verificam noi, aici, cu un mesaj clar.
          if (startDateIso === endDateIso && endTime < startTime) {
            throw new Error(`ora de sfarsit (${endTime}) nu poate fi inainte de ora de start (${startTime}), in aceeasi zi`)
          }
          courseType = (record.course_type ?? '').toString().trim() || 'TBD'

          for (const rawTrainer of parseTrainersList(record.trainer)) {
            const name = await ensureListValue('trainers', trainersCache, rawTrainer)
            if (!trainerNames.includes(name)) trainerNames.push(name)
          }
          for (const rawRoom of parseRoomsList(record.room)) {
            const name = await ensureRoomValue(roomsCache, rawRoom)
            if (!roomNames.includes(name)) roomNames.push(name)
          }
          responsibleName = await ensureListValue('responsible_persons', respCache, record.responsible)

          // curs anulat = nu mai ocupa sala/trainerul, deci nu se verifica
          // suprapunerea (aceeasi regula ca in formularul de curs)
          const isCancelled = parseCancelledFlag(record.cancelled)

          const roomConflict = isCancelled ? null : await findRoomsConflict(roomNames, startDateIso, endDateIso, startTime, endTime)
          if (roomConflict) {
            const err = new Error(`cel putin una dintre salile "${roomNames.join(', ')}" e deja rezervata de cursul "${roomConflict.name}" in acest interval`)
            err.conflictCourse = roomConflict
            throw err
          }
          const trainerConflict = isCancelled ? null : await findTrainersConflict(trainerNames, startDateIso, endDateIso, startTime, endTime)
          if (trainerConflict) {
            const err = new Error(`cel putin unul dintre trainerii "${trainerNames.join(', ')}" e deja programat la cursul "${trainerConflict.name}" in acest interval`)
            err.conflictCourse = trainerConflict
            throw err
          }

          const payload = {
            name: String(record.name).trim(),
            start_date: startDateIso,
            end_date: endDateIso,
            start_time: startTime,
            end_time: endTime,
            course_type: courseType,
            trainers: trainerNames,
            rooms: roomNames,
            responsible: responsibleName,
            participants_group: (record.participants_group ?? '').toString().trim() || null,
            participants_count: record.participants_count ? Number(record.participants_count) : null,
            course_area: (record.course_area ?? '').toString().trim() || null,
            target_audience: (record.target_audience ?? '').toString().trim() || null,
            invite_mail: (record.invite_mail ?? '').toString().trim() || null,
            catering: (record.catering ?? '').toString().trim() || null,
            notes: (record.notes ?? '').toString().trim() || null,
            cancelled: isCancelled,
            created_by: user.id,
            created_by_email: user.email,
            updated_by_email: user.email,
          }

          const { error } = await supabase.from('courses').insert(payload)
          if (error) throw new Error(error.message)
          successCount++
        } catch (err) {
          failures.push({ row: excelRowNumber, reason: err.message })
          if (err.conflictCourse) {
            // pastram randul in ACELASI format ca modelul de import (nu
            // valorile brute din Excel, ci cele deja normalizate - data in
            // ZZ/LL/AAAA, traineri uniti prin virgula, etc.) - usor de
            // corectat si reimportat direct din fisierul exportat
            conflictRowsLocal.push({
              name: String(record.name || '').trim(),
              startDMY: isoToDMY(startDateIso),
              endDMY: isoToDMY(endDateIso),
              startTime,
              endTime,
              courseType,
              trainers: trainerNames.join(', '),
              room: roomNames.join(', '),
              responsible: responsibleName,
              participantsGroup: (record.participants_group ?? '').toString().trim(),
              participantsCount: record.participants_count ?? '',
              courseArea: (record.course_area ?? '').toString().trim(),
              targetAudience: (record.target_audience ?? '').toString().trim(),
              inviteMail: (record.invite_mail ?? '').toString().trim(),
              catering: (record.catering ?? '').toString().trim(),
              notes: (record.notes ?? '').toString().trim(),
              conflictName: err.conflictCourse.name,
              conflictStartDMY: isoToDMY(err.conflictCourse.start_date),
            })
          }
        }
      }

      setResults({ successCount, failures })
      setConflictRows(conflictRowsLocal)
    } catch (err) {
      setResults({ successCount: 0, failures: [{ row: '-', reason: err.message }] })
    } finally {
      setImporting(false)
      setProgress(null)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  return (
    <div className="admin-section">
      <h3>Import cursuri din Excel</h3>
      <p className="admin-hint">
        Incarca un fisier Excel cu cursuri (un curs pe rand) - se importa direct in calendar.
        Descarca mai intai modelul de mai jos, ca sa fii sigur ca fisierul are coloanele potrivite.
      </p>

      <div className="admin-import-format-help">
        <strong>Format asteptat</strong>
        <ul>
          <li><strong>Obligatorii</strong>: Denumire curs, Data start, Data sfarsit</li>
          <li><strong>Format data</strong>: ZZ/LL/AAAA (ex: 24/08/2026) - functioneaza si daca celula e formatata ca data in Excel</li>
          <li><strong>Format ora</strong>: HH:MM (ex: 09:00) - optional, implicit 09:00-17:00</li>
          <li><strong>Tip curs</strong>: live / online / blended / TBD - optional, implicit TBD</li>
          <li><strong>Trainer</strong> - optional, implicit TBD. Poti pune mai multi traineri intr-o singura celula, separati prin virgula (ex: "Ion Popescu, Maria Ionescu") - pentru cursuri cu co-facilitare.</li>
          <li><strong>Sala</strong> - optional, implicit TBD. La fel ca Trainer, poti pune mai multe sali intr-o singura celula, separate prin virgula - pentru cursuri cu multi participanti, care nu incap intr-o singura sala. Daca exista doua sali cu acelasi nume, in orase diferite, scrie-l ca "Nume (Oras)" (ex: "Sala 1 (Cluj)"), ca sa fie clar despre care e vorba.</li>
          <li><strong>Responsabil</strong> - optional, implicit TBD.</li>
          <li>Un nume (trainer/sala/responsabil) care nu exista deja in lista se creeaza automat, exact ca la adaugarea manuala a unui curs.</li>
          <li><strong>Fisier de backup</strong>: poti incarca direct fisierul descarcat din Setari → Backup calendar; se foloseste automat foaia "Import". Coloana optionala "Anulat" (Da) importa cursul ca anulat.</li>
          <li>Restul coloanelor (Grup participanti, Nr. participanti, Categorie, Public tinta, Mail invitare, Catering, Observatii) sunt optionale.</li>
          <li><strong>Ordinea coloanelor nu conteaza</strong> - fiecare e recunoscuta dupa denumirea din antet (primul rand al fisierului), nu dupa pozitie.</li>
          <li>Randurile cu sala sau trainer deja ocupate in acel interval sunt respinse automat (aceeasi regula ca la adaugarea manuala) - restul randurilor se importa normal; vezi raportul de mai jos, dupa import.</li>
        </ul>
      </div>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" className="secondary-btn" onClick={downloadTemplate}>
          Descarca model Excel
        </button>
        <button type="button" onClick={() => fileInputRef.current?.click()} disabled={importing}>
          {importing ? 'Se importa...' : 'Incarca fisier Excel'}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".xlsx,.xls"
          style={{ display: 'none' }}
          onChange={handleFile}
        />
      </div>

      {importing && progress && (
        <p className="admin-hint">Se proceseaza randul {progress.done + 1} din {progress.total}...</p>
      )}

      {results && (
        <div className={results.failures.length > 0 ? 'form-warning' : 'auth-info'} style={{ marginTop: 12 }}>
          <strong>
            {results.successCount} {results.successCount === 1 ? 'curs importat' : 'cursuri importate'} cu succes.
          </strong>
          {results.failures.length > 0 && (
            <>
              <div style={{ marginTop: 6 }}>
                {results.failures.length} {results.failures.length === 1 ? 'rand respins' : 'randuri respinse'}:
              </div>
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {results.failures.map((f, i) => (
                  <li key={i}>randul {f.row}: {f.reason}</li>
                ))}
              </ul>
              {conflictRows.length > 0 && (
                <button
                  type="button"
                  className="secondary-btn"
                  style={{ marginTop: 10 }}
                  onClick={downloadConflictRows}
                >
                  Descarca randurile cu suprapunere ({conflictRows.length}) — Excel
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

export default function AdminPanel() {
  const [backupDirty, setBackupDirty] = useState(false)

  return (
    <div className={`admin-page ${backupDirty ? 'admin-page-with-floating-bar' : ''}`}>
      <h2>Administrare</h2>
      <p className="admin-hint">
        Aici gestionezi listele care alimenteaza dropdown-urile din formularul de curs.
        Debifarea "Activ" ascunde elementul din formulare fara sa stearga cursurile existente.
        Poti adauga elemente unul cate unul, sau importa in bloc dintr-un fisier Excel.
      </p>
      <ListManager
        title="Traineri"
        table="trainers"
        extraColumns={[{ key: 'company', label: 'Companie', type: 'text' }]}
        importHint="Fisier cu doua coloane: nume trainer, companie (optional)."
      />
      <ListManager
        title="Sali"
        table="rooms"
        extraColumns={[
          { key: 'city', label: 'Oras', type: 'text' },
          { key: 'capacity', label: 'Capacitate', type: 'number' },
          { key: 'ownership', label: 'Tip sala', type: 'choice', defaultValue: 'externa' },
        ]}
        importHint="Fisier cu patru coloane: nume sala, oras (optional), capacitate (optional), tip sala (Proprie / Externa, optional - implicit Externa). Pot exista sali cu acelasi nume, in orase diferite - raman distincte."
      />
      <ListManager title="Responsabili" table="responsible_persons" />
      <ImportCoursesPanel />
      <UsersManager />
      <BackupSettingsPanel onDirtyChange={setBackupDirty} />
    </div>
  )
}
