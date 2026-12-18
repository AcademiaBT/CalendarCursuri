// Construieste fisierul Excel de backup al calendarului, cu DOUA foi:
//
//  1. "Cursuri" (foaia implicita, cea care se deschide prima) - pentru
//     oameni: antete clare, date reale in format zz/ll/aaaa (sortabile si
//     filtrabile in Excel), stare Activ/Anulat, traineri cu companie,
//     cine a adaugat / modificat ultima oara cursul. Sortat cronologic.
//
//  2. "Import" - exact formatul asteptat de importul de cursuri din
//     Administrare (aceleasi antete ca la "Descarca model Excel", plus
//     coloana "Anulat"). Se poate incarca direct inapoi in aplicatie.
//     Importul cauta foaia cu numele "Import" (vezi pickImportSheetName din
//     courseImport.js), deci fisierul intreg se poate incarca asa cum e.
//
// Acelasi cod e folosit de DOUA locuri: butonul "Descarca backup" din Setari
// (ruleaza in browser) si scriptul de backup automat de pe GitHub Actions
// (ruleaza in Node). De aceea functia primeste biblioteca XLSX ca argument,
// in loc sa o importe, si nu foloseste nimic specific browserului.

// foaia pentru import e MEREU cea cu acest nume - schimbarea lui trebuie
// facuta si in pickImportSheetName (courseImport.js)
export const IMPORT_SHEET_NAME = 'Import'
export const FRIENDLY_SHEET_NAME = 'Cursuri'

// aceleasi antete ca modelul de import din Administrare, plus "Anulat"
export const IMPORT_HEADERS = [
  'Denumire curs', 'Data start', 'Data sfarsit', 'Ora start', 'Ora sfarsit',
  'Tip curs', 'Trainer', 'Sala', 'Responsabil', 'Grup participanti',
  'Nr participanti', 'Categorie', 'Public tinta', 'Mail invitare', 'Catering', 'Observatii',
  'Anulat',
]

export const FRIENDLY_HEADERS = [
  'Denumire curs', 'Stare', 'Data start', 'Ora start', 'Data sfarsit', 'Ora sfarsit',
  'Tip curs', 'Trainer', 'Sala', 'Responsabil', 'Grup participanti', 'Nr participanti',
  'Categorie', 'Public tinta', 'Mail invitare', 'Catering', 'Observatii',
  'Adaugat de', 'Ultima modificare de',
]

// "2026-12-09" -> "09/12/2026" (formatul din modelul de import)
function isoToDMY(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[3]}/${m[2]}/${m[1]}` : ''
}

// "2026-12-09" -> numarul serial Excel al zilei (pentru o celula de tip data
// reala). Numaram zile cu aritmetica UTC, fara nicio ambiguitate de fus orar.
function isoToExcelSerial(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (!m) return null
  const utc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return Math.round((utc - Date.UTC(1899, 11, 30)) / 86400000)
}

const hhmm = (t) => (t ? String(t).slice(0, 5) : '')

// "A", "B", ..., "Z", "AA"... pentru adresele celulelor
function columnLetter(index) {
  let n = index
  let letters = ''
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return letters
}

// cronologic: data, apoi ora, apoi denumirea
export function sortCoursesChronologically(courses) {
  return [...(courses || [])].sort((a, b) => (
    String(a.start_date || '').localeCompare(String(b.start_date || '')) ||
    String(a.start_time || '').localeCompare(String(b.start_time || '')) ||
    String(a.name || '').localeCompare(String(b.name || ''), 'ro')
  ))
}

// randul foii prietenoase pentru un curs
function friendlyRow(course, trainerCompanies) {
  const trainers = (course.trainers || []).map((t) => (
    trainerCompanies[t] ? `${t} (${trainerCompanies[t]})` : t
  ))
  return [
    course.name || '',
    course.cancelled ? 'Anulat' : 'Activ',
    isoToExcelSerial(course.start_date),
    hhmm(course.start_time),
    isoToExcelSerial(course.end_date),
    hhmm(course.end_time),
    course.course_type || '',
    trainers.join(', '),
    (course.rooms || []).join(', '),
    course.responsible || '',
    course.participants_group || '',
    course.participants_count ?? '',
    course.course_area || '',
    course.target_audience || '',
    course.invite_mail || '',
    course.catering || '',
    course.notes || '',
    course.created_by_email || '',
    course.updated_by_email || '',
  ]
}

// randul foii de import - fara companii, cu datele ca text zz/ll/aaaa, exact
// ca in modelul de import
function importRow(course) {
  return [
    course.name || '',
    isoToDMY(course.start_date),
    isoToDMY(course.end_date),
    hhmm(course.start_time),
    hhmm(course.end_time),
    course.course_type || '',
    (course.trainers || []).join(', '),
    (course.rooms || []).join(', '),
    course.responsible || '',
    course.participants_group || '',
    course.participants_count ?? '',
    course.course_area || '',
    course.target_audience || '',
    course.invite_mail || '',
    course.catering || '',
    course.notes || '',
    course.cancelled ? 'Da' : '',
  ]
}

// courses: toate cursurile (randuri din tabelul "courses");
// trainerCompanies: { [nume trainer]: companie } - doar pentru foaia prietenoasa
export function buildBackupWorkbook(XLSX, courses, trainerCompanies = {}) {
  const sorted = sortCoursesChronologically(courses)

  // --- foaia 1: prietenoasa ---
  const friendlyData = [FRIENDLY_HEADERS, ...sorted.map((c) => friendlyRow(c, trainerCompanies))]
  const friendlySheet = XLSX.utils.aoa_to_sheet(friendlyData)
  // coloanele de data (C si E) sunt date reale Excel, afisate zz/ll/aaaa
  ;[2, 4].forEach((colIndex) => {
    for (let r = 1; r < friendlyData.length; r++) {
      const cell = friendlySheet[`${columnLetter(colIndex)}${r + 1}`]
      if (cell && typeof cell.v === 'number') {
        cell.t = 'n'
        cell.z = 'dd/mm/yyyy'
      }
    }
  })
  friendlySheet['!cols'] = [
    { wch: 38 }, { wch: 9 }, { wch: 12 }, { wch: 9 }, { wch: 12 }, { wch: 9 },
    { wch: 10 }, { wch: 30 }, { wch: 24 }, { wch: 16 }, { wch: 20 }, { wch: 12 },
    { wch: 18 }, { wch: 18 }, { wch: 18 }, { wch: 14 }, { wch: 34 },
    { wch: 28 }, { wch: 28 },
  ]
  // filtre pe antet (sageata de filtrare pe fiecare coloana)
  friendlySheet['!autofilter'] = {
    ref: `A1:${columnLetter(FRIENDLY_HEADERS.length - 1)}${Math.max(friendlyData.length, 2)}`,
  }

  // --- foaia 2: pentru import ---
  const importData = [IMPORT_HEADERS, ...sorted.map(importRow)]
  const importSheet = XLSX.utils.aoa_to_sheet(importData)
  importSheet['!cols'] = IMPORT_HEADERS.map(() => ({ wch: 18 }))

  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, friendlySheet, FRIENDLY_SHEET_NAME)
  XLSX.utils.book_append_sheet(workbook, importSheet, IMPORT_SHEET_NAME)
  return workbook
}
