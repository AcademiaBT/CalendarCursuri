import { useState } from 'react'
import * as XLSX from 'xlsx'
import { supabase } from '../../supabaseClient'
import { buildBackupWorkbook } from '../../utils/backupWorkbook'
import { fetchAllRows } from '../../utils/fetchAll'

// Buton "Descarca backup" - disponibil pentru toti utilizatorii. Genereaza
// fisierul direct in browser (fara email, deci nu depinde de filtrele de
// posta ale firmei) cu TOATE cursurile din calendar, inclusiv cele anulate.
// Formatul fisierului (doua foi) e descris in utils/backupWorkbook.js.
export default function BackupDownloadSection() {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState(null) // { type: 'ok' | 'error', text }

  async function handleDownload() {
    setBusy(true)
    setMessage(null)
    try {
      const [coursesResult, trainersResult] = await Promise.all([
        fetchAllRows(() => supabase
          .from('courses')
          .select('*')
          .order('start_date', { ascending: true })
          .order('start_time', { ascending: true })
          .order('id', { ascending: true })),
        supabase.from('trainers').select('name, company'),
      ])
      if (coursesResult.error) throw coursesResult.error

      const trainerCompanies = {}
      ;(trainersResult.data || []).forEach((t) => {
        if (t.company && t.company.trim()) trainerCompanies[t.name] = t.company.trim()
      })

      const courses = coursesResult.data
      const workbook = buildBackupWorkbook(XLSX, courses, trainerCompanies)
      XLSX.writeFile(workbook, `backup-cursuri-${new Date().toISOString().slice(0, 10)}.xlsx`)
      setMessage({ type: 'ok', text: `Backup descarcat: ${courses.length} cursuri.` })
    } catch (err) {
      setMessage({ type: 'error', text: `Nu am putut genera backup-ul: ${err.message || err}` })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="admin-section">
      <h3>Backup calendar</h3>
      <p className="admin-hint">
        Descarca un fisier Excel cu toate cursurile din calendar, inclusiv cele anulate. Fisierul are doua foi:
        {' '}<strong>Cursuri</strong> (usor de citit si de filtrat) si <strong>Import</strong> (in formatul
        din Administrare → Import cursuri, ca sa poata fi incarcat inapoi in aplicatie).
      </p>
      <button type="button" onClick={handleDownload} disabled={busy}>
        {busy ? 'Se genereaza...' : 'Descarca backup'}
      </button>
      {message && (
        <p className={message.type === 'error' ? 'auth-error' : 'admin-hint'} style={{ marginTop: 10 }}>
          {message.text}
        </p>
      )}
    </div>
  )
}
