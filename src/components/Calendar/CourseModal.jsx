import { useEffect, useState } from 'react'
import { supabase } from '../../supabaseClient'
import { useAuth } from '../../contexts/AuthContext'
import { toISODate } from '../../utils/dateHelpers'
import { normalizeForCompare, findFuzzyMatch } from '../../utils/fuzzyMatch'
import { DEFAULT_OWNERSHIP, OWNERSHIP_OPTIONS } from '../../utils/roomOwnership'
import { roomDisplayName, parseRoomDisplay } from '../../utils/roomDisplay'
import { timesOverlap } from '../../utils/timeOverlap'
import DateInputRO from '../DateInputRO'
import TimeInputRO from '../TimeInputRO'

const COURSE_TYPES = ['TBD', 'live', 'online', 'blended']

// Doar aceste campuri apartin formularului. Cursul incarcat din baza de date
// (prin select('*')) mai contine si alte coloane - id, created_at, created_by,
// si "period" (coloana calculata automat, folosita pentru garantia anti-
// suprapunere) - care nu trebuie niciodata retrimise la salvare: Postgres
// refuza scrierea directa pe coloana calculata, iar restul nu apartin
// formularului editabil.
const FORM_FIELDS = [
  'name', 'course_type', 'start_date', 'end_date', 'start_time', 'end_time',
  'trainers', 'rooms', 'participants_group', 'participants_count',
  'responsible', 'invite_mail', 'catering', 'notes', 'course_area', 'target_audience',
  'cancelled',
]

// sala/tip curs/responsabil sunt obligatorii; cursurile mai vechi, salvate
// inainte de aceasta regula, pot avea valoarea goala - le tratam ca "TBD"
// la afisare. "trainers" si "rooms" sunt liste (co-facilitare / mai multe
// sali) - la fel, raman cel putin ["TBD"] daca vin goale.
function pickFormFields(source) {
  const result = {}
  for (const key of FORM_FIELDS) {
    result[key] = source[key] ?? ''
  }
  result.trainers = Array.isArray(source.trainers) && source.trainers.length > 0 ? source.trainers : ['TBD']
  result.rooms = Array.isArray(source.rooms) && source.rooms.length > 0 ? source.rooms : ['TBD']
  if (!result.course_type) result.course_type = 'TBD'
  if (!result.responsible) result.responsible = 'TBD'
  result.cancelled = Boolean(source.cancelled)
  return result
}

const emptyForm = (startDate, defaultResponsible) => ({
  name: '',
  course_type: 'TBD',
  start_date: startDate,
  end_date: startDate,
  start_time: '09:00',
  end_time: '17:00',
  trainers: ['TBD'],
  rooms: ['TBD'],
  participants_group: '',
  participants_count: '',
  responsible: defaultResponsible || 'TBD',
  invite_mail: '',
  catering: '',
  notes: '',
  course_area: '',
  target_audience: '',
  cancelled: false,
})

// gaseste elementul din lista (traineri/sali/responsabili) a carui nume se
// potriveste cu valoarea data, dupa normalizare (spatii/punctuatie/majuscule)
// - folosit atat pentru afisarea unui indiciu langa camp, cat si la salvare
// erorile brute de la baza de date sunt in engleza si tehnice - pentru cele
// previzibile afisam un mesaj in romana
function friendlyDbError(err, fallback) {
  if (err?.code === '23505') {
    return 'Exista deja o valoare cu acest nume in lista. Inchide si redeschide formularul, apoi incearca din nou.'
  }
  return err?.message || fallback
}

function trainerDisplay(t) {
  const company = (t.company || '').trim()
  return company ? `${t.name} (${company})` : t.name
}

function findMatch(list, rawValue) {
  const value = normalizeForCompare(rawValue)
  if (!value) return null
  return list.find((item) => normalizeForCompare(item.name) === value) || null
}

// indiciul aratat sub un combobox (Trainer/Sala/Responsabil): fie ca
// valoarea scrisa e noua (va fi creata automat la salvare), fie ca e deja
// in lista dar inactiva, fie (pentru sali) capacitatea, daca exista
function comboHint(rawValue, list, { withCapacity = false } = {}) {
  const value = (rawValue || '').trim()
  if (!value || value === 'TBD') return null
  const existing = findMatch(list, value)
  if (!existing) return `nou — va fi adaugat automat in lista la salvare`
  if (!existing.active) return `inactiv in lista (poate fi folosit oricum)`
  if (withCapacity && existing.capacity) return `${existing.capacity} locuri`
  return null
}

// acelasi indiciu discret, dar pentru campuri text libere, FARA lista
// gestionata in spate (Arie curs/categorie, Public tinta) - nu se "creeaza"
// nimic separat la salvare (valoarea se scrie direct pe curs), deci
// formularea difera de comboHint (care are efect real intr-o lista din
// Administrare)
function freeTextHint(rawValue, options) {
  const value = normalizeForCompare(rawValue)
  if (!value) return null
  const exists = options.some((o) => normalizeForCompare(o) === value)
  return exists ? null : 'valoare noua'
}

// bannerul neblocant "seamana cu X deja existent" - afisat la parasirea
// campului (onBlur), cand valoarea scrisa nu e o potrivire exacta, dar e
// foarte apropiata de una deja existenta (posibil typo). Userul poate
// ignora complet si salva oricum cu ce a scris - nu blocheaza nimic.
function FuzzySuggestion({ suggestion, onAccept, onDismiss }) {
  return (
    <span className="fuzzy-hint">
      seamana cu <strong>„{suggestion}"</strong>, deja existent —{' '}
      <button type="button" className="fuzzy-hint-btn" onClick={onAccept}>foloseste-l</button>
      {' '}·{' '}
      <button type="button" className="fuzzy-hint-btn fuzzy-hint-btn-secondary" onClick={onDismiss}>nu, e nou</button>
    </span>
  )
}

export default function CourseModal({ initialDate, course, onClose, onSaved, initialCloneMode = false }) {
  const { user, profile, isAdmin } = useAuth()
  // la un curs nou, implicit responsabilul e chiar userul logat (primul din
  // lista lui, daca are mai multi asociati - vezi Administrare -> Useri) -
  // ramane insa un camp normal, editabil, inclusiv inapoi la TBD, daca de
  // fapt nu userul curent e responsabilul potrivit
  const [form, setForm] = useState(
    course ? pickFormFields(course) : emptyForm(toISODate(initialDate), profile?.responsible_names?.[0])
  )
  const [sameDayCourse, setSameDayCourse] = useState(
    course ? course.start_date === course.end_date : false
  )
  const [trainers, setTrainers] = useState([])
  const [rooms, setRooms] = useState([])
  const [responsiblePersons, setResponsiblePersons] = useState([])
  const [categoryOptions, setCategoryOptions] = useState([])
  const [audienceOptions, setAudienceOptions] = useState([])
  const [error, setError] = useState('')
  const [conflictWarning, setConflictWarning] = useState('')
  const [busy, setBusy] = useState(false)
  // textul din campul "adauga trainer" - separat de form.trainers (lista
  // deja adaugata), ca sa poata fi golit dupa fiecare adaugare
  const [trainerInput, setTrainerInput] = useState('')
  // compania trainerului nou (sau a unui trainer existent care inca n-are
  // companie) - se completeaza odata cu numele; identitatea trainerului
  // ramane doar numele (compania e informativa)
  const [trainerCompanyInput, setTrainerCompanyInput] = useState('')
  // { [nume normalizat]: companie } - companiile introduse pentru trainerii
  // adaugati deja in lista cursului, dar inca nesalvate in baza de date
  const [pendingTrainerCompanies, setPendingTrainerCompanies] = useState({})
  // la fel, pentru campul "adauga sala" - plus un camp separat pentru oras,
  // folosit doar cand se creeaza o sala noua (daca alegi una deja
  // existenta din sugestii, orasul ei e deja inclus in text)
  const [roomInput, setRoomInput] = useState('')
  const [roomCityInput, setRoomCityInput] = useState('')
  // tipul salii NOI (Proprie / Externa) - implicit Externa; comutatorul apare
  // doar cand numele scris nu e o sala existenta. Salile noi adaugate cu "+"
  // isi pastreaza alegerea in pendingRoomOwnership pana la salvarea cursului,
  // cand sunt create efectiv in baza de date.
  const [roomOwnershipInput, setRoomOwnershipInput] = useState(DEFAULT_OWNERSHIP)
  const [pendingRoomOwnership, setPendingRoomOwnership] = useState({})
  // { field, suggestion } | null - un singur banner de similaritate activ
  // odata, pentru campul pe care userul tocmai l-a parasit (onBlur)
  const [fuzzyHint, setFuzzyHint] = useState(null)

  const isExistingCourse = Boolean(course?.id)
  // "clona" transforma temporar modalul din "editare" in "adaugare noua",
  // pastrand toate valorile completate ca punct de plecare - restul
  // codului (isEditing) trateaza automat clona ca pe un curs nou, fara sa
  // fie nevoie de nicio alta schimbare (insert in loc de update la Salveaza,
  // butonul Sterge dispare, "Curs anulat" dispare, etc.)
  const [isCloning, setIsCloning] = useState(false)
  const isEditing = isExistingCourse && !isCloning
  // orice user logat poate edita orice curs, indiferent cine l-a creat -
  // stergerea ramane insa restrictionata (vezi canDelete mai jos), separat
  const canEdit = true
  const canDelete = !isEditing || isAdmin || course.created_by === user?.id

  useEffect(() => {
    supabase.from('trainers').select('*').order('name').then(({ data }) => setTrainers(data || []))
    supabase.from('rooms').select('*').order('name').then(({ data }) => setRooms(data || []))
    supabase.from('responsible_persons').select('*').order('name').then(({ data }) => setResponsiblePersons(data || []))
    // "Arie curs" si "Public tinta" sunt campuri libere, fara lista gestionata
    // in Administrare - le oferim totusi ca sugestii (datalist), din ce s-a
    // mai scris deja pe alte cursuri, ca sa nu apara variante gen "Soft
    // skills" / "soft-skills" din greseala de tastare
    supabase.from('courses').select('course_area, target_audience').then(({ data }) => {
      const rows = data || []
      setCategoryOptions([...new Set(rows.map((r) => r.course_area).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ro')))
      setAudienceOptions([...new Set(rows.map((r) => r.target_audience).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ro')))
    })
  }, [])

  // in lista de sugestii, trainerul apare ca "Nume (Companie)" (doar numele,
  // daca nu are companie)
  const trainerOptions = ['TBD', ...trainers.filter((t) => t.active).map(trainerDisplay)]
  const typedTrainer = findTrainerByText(trainerInput)
  // compania unui trainer existent care deja o are nu se schimba de aici
  // (doar adminul o poate corecta din Administrare)
  const trainerCompanyLocked = Boolean(typedTrainer && (typedTrainer.company || '').trim())
  const roomNames = ['TBD', ...rooms.filter((r) => r.active).map(roomDisplayName)]
  const responsibleNames = ['TBD', ...responsiblePersons.filter((r) => r.active).map((r) => r.name)]

  function update(field, value) {
    setForm((f) => ({ ...f, [field]: value }))
    // daca userul reincepe sa scrie in campul pentru care era afisat un
    // banner de similaritate, il ascundem - nu mai e relevant pentru noua valoare
    setFuzzyHint((h) => (h?.field === field ? null : h))
  }

  // la parasirea campului (onBlur): daca valoarea scrisa nu e o potrivire
  // exacta, dar e foarte apropiata de una deja existenta, aratam bannerul.
  // Complet neblocant - daca userul nu raspunde si apasa Salveaza, se
  // foloseste ce a scris el, ca si cum bannerul n-ar fi aparut.
  //
  // IMPORTANT: daca valoarea se potriveste deja EXACT cu ceva existent (ex:
  // a fost aleasa direct din lista), nu mai verificam similaritatea deloc -
  // nu s-ar crea nimic nou, deci n-are sens sa intrebam "seamana cu X?" cand
  // userul tocmai a ales ceva deja existent (chiar daca acel ceva seamana,
  // la randul lui, cu alta intrare din lista - nu e vina userului acum).
  function checkFuzzy(field, value, existingNames) {
    const alreadyExists = existingNames.some((n) => normalizeForCompare(n) === normalizeForCompare(value))
    if (alreadyExists) {
      setFuzzyHint(null)
      return
    }
    const suggestion = findFuzzyMatch(value, existingNames)
    setFuzzyHint(suggestion ? { field, suggestion } : null)
  }

  // Trainer/Sala/Responsabil pornesc cu "TBD" ca valoare implicita - fara
  // sa o golim la click, sugestiile din datalist raman filtrate dupa "TBD"
  // (nu se potriveste cu nimic altceva), deci userul trebuie sa stearga
  // manual inainte sa vada lista completa. La focus, daca valoarea e chiar
  // "TBD" (nemodificata), o golim automat - lista completa apare imediat.
  function clearDefaultOnFocus(field, currentValue) {
    if (currentValue === 'TBD') update(field, '')
  }
  // daca userul a deschis campul (l-a golit) dar a plecat fara sa aleaga
  // nimic, revenim la "TBD" - e un camp obligatoriu, nu poate ramane gol
  function restoreDefaultOnBlur(field, currentValue) {
    if (!currentValue.trim()) update(field, 'TBD')
  }
  // adauga un nume in lista de traineri a cursului - scoate "TBD" daca era
  // acolo ca placeholder (nu are sens sa ramana amestecat cu nume reale),
  // si nu adauga duplicate (comparatie dupa normalizare, nu text exact)
  // potriveste un text (nume simplu sau "Nume (Companie)") cu un trainer
  // existent din lista
  function findTrainerByText(text) {
    const v = normalizeForCompare(text)
    if (!v) return null
    return trainers.find((t) => normalizeForCompare(t.name) === v || normalizeForCompare(trainerDisplay(t)) === v) || null
  }
  // text scris + companie scrisa -> { name, company, existing }. Daca textul
  // e un trainer existent, se foloseste numele lui canonic. Pentru un trainer
  // nou scris ca "Nume (Companie)", partea din paranteza devine companie
  // (cand campul separat de companie e gol).
  function resolveTrainerEntry(rawText, companyText) {
    const raw = (rawText || '').trim()
    const existing = findTrainerByText(raw)
    if (existing) return { name: existing.name, company: (companyText || '').trim(), existing }
    let name = raw
    let company = (companyText || '').trim()
    const m = raw.match(/^(.*\S)\s*\(([^()]+)\)\s*$/)
    if (m && !company) {
      name = m[1].trim()
      company = m[2].trim()
    }
    return { name, company, existing: null }
  }
  // textul din chip: "Nume (Companie)" cand compania e cunoscuta (din lista
  // sau introdusa acum, inca nesalvata)
  function trainerChipLabel(name) {
    if (name === 'TBD') return name
    const existing = findTrainerByText(name)
    const saved = existing ? (existing.company || '').trim() : ''
    const pending = pendingTrainerCompanies[normalizeForCompare(existing ? existing.name : name)] || ''
    const company = saved || pending
    return company ? `${name} (${company})` : name
  }

  function addTrainerToArray(rawName) {
    const raw = (rawName || '').trim()
    if (!raw) return
    setForm((f) => {
      const withoutTBD = f.trainers.filter((t) => t !== 'TBD')
      const already = withoutTBD.some((t) => normalizeForCompare(t) === normalizeForCompare(raw))
      const next = already ? withoutTBD : [...withoutTBD, raw]
      return { ...f, trainers: next.length > 0 ? next : ['TBD'] }
    })
  }
  function removeTrainer(name) {
    setForm((f) => {
      const next = f.trainers.filter((t) => t !== name)
      return { ...f, trainers: next.length > 0 ? next : ['TBD'] }
    })
  }
  // aceleasi functii, pentru lista de sali (cursuri cu multi participanti,
  // care nu incap intr-o singura sala)
  function addRoomToArray(rawName) {
    const raw = (rawName || '').trim()
    if (!raw) return
    setForm((f) => {
      const withoutTBD = f.rooms.filter((r) => r !== 'TBD')
      const already = withoutTBD.some((r) => normalizeForCompare(r) === normalizeForCompare(raw))
      const next = already ? withoutTBD : [...withoutTBD, raw]
      return { ...f, rooms: next.length > 0 ? next : ['TBD'] }
    })
  }
  function removeRoom(name) {
    setForm((f) => {
      const next = f.rooms.filter((r) => r !== name)
      return { ...f, rooms: next.length > 0 ? next : ['TBD'] }
    })
  }
  // click pe "+" (sau Enter) langa campul de adaugare trainer - daca
  // valoarea scrisa nu exista si nu seamana cu nimic, o adauga direct; daca
  // seamana cu ceva existent, arata bannerul si ASTEAPTA raspunsul userului
  // inainte sa adauge orice (evita sa adauge apoi sa mai schimbe)
  function handleAddTrainer() {
    const raw = trainerInput.trim()
    if (!raw) return
    const entry = resolveTrainerEntry(raw, trainerCompanyInput)
    if (!entry.existing) {
      const suggestion = findFuzzyMatch(entry.name, trainers.map((t) => t.name))
      if (suggestion) {
        setFuzzyHint({ field: 'trainer', suggestion, pendingValue: entry.name, pendingCompany: entry.company })
        return
      }
    }
    commitTrainer(entry.name, entry.company)
  }
  // adauga trainerul in lista cursului si retine compania introdusa (daca
  // trainerul e nou sau inca nu are companie) pentru salvarea ulterioara
  function commitTrainer(name, company) {
    addTrainerToArray(name)
    const existing = findTrainerByText(name)
    const cleanCompany = (company || '').trim()
    if (cleanCompany && !(existing && (existing.company || '').trim())) {
      setPendingTrainerCompanies((prev) => ({ ...prev, [normalizeForCompare(existing ? existing.name : name)]: cleanCompany }))
    }
    setTrainerInput('')
    setTrainerCompanyInput('')
  }
  function onTrainerInputChange(value) {
    setTrainerInput(value)
    // alegerea unui trainer existent din lista completeaza singura compania
    const found = findTrainerByText(value)
    if (found) setTrainerCompanyInput((found.company || '').trim())
  }
  // aceeasi logica, pentru campul de adaugare sala - cu o diferenta: pot
  // exista doua sali cu acelasi nume, in orase diferite, deci identitatea
  // reala e "Nume (Oras)" (vezi utils/roomDisplay.js). Daca ce a scris
  // userul se potriveste deja exact cu o sala existenta (a ales-o din
  // sugestii, care includ deja orasul), folosim direct textul ales; altfel,
  // combinam cu orasul scris separat (daca a completat ceva acolo).
  function handleAddRoom() {
    const raw = roomInput.trim()
    if (!raw) return
    const existingNames = rooms.map(roomDisplayName)
    const alreadyExists = existingNames.some((n) => normalizeForCompare(n) === normalizeForCompare(raw))
    const city = roomCityInput.trim()
    const combined = alreadyExists || !city ? raw : `${raw} (${city})`
    if (!alreadyExists) {
      setPendingRoomOwnership((p) => ({ ...p, [normalizeForCompare(combined)]: roomOwnershipInput }))
      const suggestion = findFuzzyMatch(combined, existingNames)
      if (suggestion) {
        setFuzzyHint({ field: 'room', suggestion, pendingValue: combined })
        return
      }
    }
    addRoomToArray(combined)
    setRoomInput('')
    setRoomCityInput('')
    setRoomOwnershipInput(DEFAULT_OWNERSHIP)
  }
  // pentru Trainer/Sala, "accepta"/"respinge" adauga in lista (numele
  // sugerat, respectiv ce a scris userul) - pentru celelalte campuri
  // (Responsabil/Categorie/Public tinta), suprascrie valoarea, ca pana acum
  function acceptFuzzy() {
    if (!fuzzyHint) return
    if (fuzzyHint.field === 'trainer') {
      commitTrainer(fuzzyHint.suggestion, fuzzyHint.pendingCompany)
    } else if (fuzzyHint.field === 'room') {
      addRoomToArray(fuzzyHint.suggestion)
      setRoomInput('')
      setRoomCityInput('')
      setRoomOwnershipInput(DEFAULT_OWNERSHIP)
    } else {
      update(fuzzyHint.field, fuzzyHint.suggestion)
    }
    setFuzzyHint(null)
  }
  function dismissFuzzy() {
    if (fuzzyHint?.field === 'trainer' && fuzzyHint.pendingValue) {
      commitTrainer(fuzzyHint.pendingValue, fuzzyHint.pendingCompany)
    } else if (fuzzyHint?.field === 'room' && fuzzyHint.pendingValue) {
      addRoomToArray(fuzzyHint.pendingValue)
      setRoomInput('')
      setRoomCityInput('')
      setRoomOwnershipInput(DEFAULT_OWNERSHIP)
    }
    setFuzzyHint(null)
  }

  // "Curs de o zi" (bifat implicit): tine data de sfarsit sincronizata cu
  // cea de start, ca sa nu mai fie nevoie sa completezi manual amandoua
  // pentru cazul cel mai comun. Debifat, cele doua date devin independente.
  function updateStartDate(value) {
    setForm((f) => ({ ...f, start_date: value, end_date: sameDayCourse ? value : f.end_date }))
  }
  function toggleSameDayCourse(checked) {
    setSameDayCourse(checked)
    if (checked) setForm((f) => ({ ...f, end_date: f.start_date }))
  }

  // varianta pentru lista de sali (cursuri cu multi participanti, care nu
  // incap intr-o singura sala) - semnaleaza conflict daca ORICARE dintre
  // salile selectate e deja rezervata in acest interval, la alt curs
  // (aceeasi regula ca in trigger-ul din baza de date). "Online" e exclusa,
  // la fel ca "TBD" - nu e o sala fizica, nu se aplica limita de "un curs
  // odata".
  async function findRoomsConflict(roomNames) {
    const real = (roomNames || []).filter((r) => r && r !== 'TBD' && r !== 'Online')
    if (real.length === 0) return null

    let query = supabase
      .from('courses')
      .select('id, name, start_date, end_date, start_time, end_time')
      .overlaps('rooms', real)
      .eq('cancelled', false)
      .lte('start_date', form.end_date)
      .gte('end_date', form.start_date)

    if (isEditing) query = query.neq('id', course.id)

    const { data, error } = await query
    if (error) throw error

    return (data || []).find((c) => timesOverlap(form.start_time, form.end_time, c.start_time, c.end_time)) || null
  }

  // varianta pentru lista de traineri (co-facilitare) - semnaleaza conflict
  // daca ORICARE dintre trainerii selectati e deja programat in acest
  // interval, la alt curs (aceeasi regula ca in trigger-ul din baza de date)
  async function findTrainersConflict(trainerNames) {
    const real = (trainerNames || []).filter((t) => t && t !== 'TBD')
    if (real.length === 0) return null

    let query = supabase
      .from('courses')
      .select('id, name, start_date, end_date, start_time, end_time')
      .overlaps('trainers', real)
      .eq('cancelled', false)
      .lte('start_date', form.end_date)
      .gte('end_date', form.start_date)

    if (isEditing) query = query.neq('id', course.id)

    const { data, error } = await query
    if (error) throw error

    return (data || []).find((c) => timesOverlap(form.start_time, form.end_time, c.start_time, c.end_time)) || null
  }

  // verificare de conflict in timp real, cat userul completeaza formularul -
  // pur informativa (nu blocheaza nimic), ca sa afle DINAINTE sa apese
  // Salveaza, nu dupa ce a completat tot restul formularului. Verificarea
  // definitiva, care chiar blocheaza salvarea, ramane cea din handleSubmit.
  useEffect(() => {
    if (!canEdit || form.end_date < form.start_date || form.cancelled) {
      setConflictWarning('')
      return
    }
    const timeout = setTimeout(async () => {
      try {
        const messages = []
        const roomConflict = await findRoomsConflict(form.rooms)
        if (roomConflict) {
          messages.push(`Cel putin una dintre salile alese e deja rezervata in aceasta perioada de cursul "${roomConflict.name}".`)
        }
        const trainerConflict = await findTrainersConflict(form.trainers)
        if (trainerConflict) {
          messages.push(`Cel putin unul dintre trainerii alesi e deja programat in aceasta perioada la cursul "${trainerConflict.name}".`)
        }
        setConflictWarning(messages.join('\n'))
      } catch {
        // esec silentios aici - verificarea definitiva e cea din handleSubmit
      }
    }, 500)
    return () => clearTimeout(timeout)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(form.trainers), JSON.stringify(form.rooms), form.start_date, form.end_date, form.start_time, form.end_time, form.cancelled])

  // "Ion popescu" / "ION POPESCU" / "ion POPESCU" -> "Ion Popescu" - fiecare
  // cuvant incepe cu majuscula, restul literelor mici. Aplicata doar la
  // Trainer, doar cand se creeaza efectiv o valoare noua (nu schimba
  // ortografia unei valori deja existente in lista).
  function toProperCase(value) {
    return (value || '')
      .split(' ')
      .map((word) => (word ? word.charAt(0).toUpperCase() + word.slice(1).toLowerCase() : word))
      .join(' ')
  }

  // daca valoarea scrisa in combobox (Trainer/Sala/Responsabil) nu exista
  // inca in lista gestionata din Administrare, o creeaza automat (activa)
  // inainte de salvare, si intoarce numele "canonic" (ortografia deja
  // existenta, daca s-a potrivit dupa litere mari/mici, evitand duplicate).
  // "transform" (optional) formateaza valoarea NOUA inainte de a o crea -
  // nu se aplica peste o valoare deja existenta, gasita in lista.
  // dupa ce o valoare noua a fost creata in baza de date, o adaugam si in
  // lista locala - altfel, daca salvarea cursului esueaza apoi din alt motiv
  // (ex: conflict de sala/trainer) si userul corecteaza si apasa din nou
  // "Salveaza", formularul nu stie ca valoarea exista deja si incearca s-o
  // creeze a doua oara (eroare "duplicate key", sau - la sali fara oras -
  // un duplicat tacut)
  function rememberCreated(table, row) {
    const setter = { trainers: setTrainers, rooms: setRooms, responsible_persons: setResponsiblePersons }[table]
    setter?.((prev) => (prev.some((item) => item.id === row.id) ? prev : [...prev, row]))
  }

  async function ensureListValue(table, list, rawValue, { transform, extra } = {}) {
    const value = (rawValue || '').trim()
    if (!value || value === 'TBD') return value
    const existing = findMatch(list, value)
    if (existing) return existing.name
    const nameToInsert = transform ? transform(value) : value
    const { data, error } = await supabase.from(table).insert({ name: nameToInsert, active: true, ...(extra || {}) }).select().single()
    if (error) {
      // exista deja (creata intre timp - de alt user, sau la o salvare
      // anterioara): o folosim pe cea existenta, nu mai dam eroare
      if (error.code === '23505') {
        const { data: found } = await supabase.from(table).select('*').eq('name', nameToInsert).maybeSingle()
        if (found) {
          rememberCreated(table, found)
          return found.name
        }
      }
      throw error
    }
    rememberCreated(table, data)
    return data.name
  }

  // aplica ensureListValue (auto-creare + normalizare canonica) pe FIECARE
  // trainer din lista - returneaza numele canonice, fara duplicate, si fara
  // sa amestece "TBD" cu nume reale
  async function ensureTrainersList(rawTrainers, companiesByName = {}) {
    const canonical = []
    for (const raw of rawTrainers) {
      if (!raw || raw === 'TBD') continue
      const company = companiesByName[normalizeForCompare(raw)] || ''
      const existing = findMatch(trainers, raw)
      const name = await ensureListValue('trainers', trainers, raw, {
        transform: toProperCase,
        extra: company ? { company } : undefined,
      })
      // trainer existent care nu avea companie: o completam (functia din
      // baza de date accepta doar completarea unui camp gol, de orice user)
      if (existing && company && !(existing.company || '').trim()) {
        const { error: companyError } = await supabase.rpc('set_trainer_company', {
          p_trainer_id: existing.id,
          p_company: company,
        })
        if (!companyError) {
          setTrainers((prev) => prev.map((t) => (t.id === existing.id ? { ...t, company } : t)))
        }
      }
      if (!canonical.some((n) => normalizeForCompare(n) === normalizeForCompare(name))) canonical.push(name)
    }
    return canonical.length > 0 ? canonical : ['TBD']
  }

  // varianta pentru sali - identitatea reala e "Nume (Oras)" (pot exista
  // doua sali cu acelasi nume, in orase diferite), nu doar numele simplu ca
  // la ensureListValue. Daca valoarea scrisa se potriveste deja cu o sala
  // existenta (dupa numele combinat), o foloseste ca atare; altfel, separa
  // numele de oras si creeaza o sala noua, cu cele doua campuri completate.
  async function ensureRoomValue(rawValue, ownershipByRoom = {}) {
    const value = (rawValue || '').trim()
    if (!value || value === 'TBD') return value
    const existing = rooms.find((r) => normalizeForCompare(roomDisplayName(r)) === normalizeForCompare(value))
    if (existing) return roomDisplayName(existing)
    const { name, city } = parseRoomDisplay(value)
    const ownership = ownershipByRoom[normalizeForCompare(value)] || DEFAULT_OWNERSHIP
    const { data, error } = await supabase.from('rooms').insert({ name: toProperCase(name), city, active: true, ownership }).select().single()
    if (error) throw error
    rememberCreated('rooms', data)
    return roomDisplayName(data)
  }

  // aplica ensureRoomValue pe FIECARE sala din lista - returneaza numele
  // combinate canonice, fara duplicate, fara sa amestece "TBD" cu nume reale
  async function ensureRoomsList(rawRooms, ownershipByRoom = {}) {
    const canonical = []
    for (const raw of rawRooms) {
      if (!raw || raw === 'TBD') continue
      const name = await ensureRoomValue(raw, ownershipByRoom)
      if (!canonical.some((n) => normalizeForCompare(n) === normalizeForCompare(name))) canonical.push(name)
    }
    return canonical.length > 0 ? canonical : ['TBD']
  }

  async function handleSubmit(e) {
    e.preventDefault()
    setError('')

    if (form.end_date < form.start_date) {
      setError('Data de sfarsit nu poate fi inainte de data de start.')
      return
    }
    // pe aceeasi zi, ora de sfarsit nu poate fi inainte de ora de start -
    // altfel intervalul calculat in baza de date e invers, si Postgres
    // respinge cu un mesaj tehnic ("range lower bound..."), nu unul
    // inteligibil. Verificam noi, aici, cu un mesaj clar.
    if (form.end_date === form.start_date && form.end_time && form.start_time && form.end_time < form.start_time) {
      setError(`Ora de sfarsit (${form.end_time}) nu poate fi inainte de ora de start (${form.start_time}), in aceeasi zi.`)
      return
    }

    // text ramas necompletat in campurile "adauga trainer"/"adauga sala"
    // (userul a scris, dar a uitat sa apese "+" sau Enter) se adauga automat
    // aici, inainte de salvare - altfel se pierdea silentios, iar cursul
    // ramanea cu TBD pe acel camp, fara nicio avertizare
    function mergeArrayInput(baseArray, rawValue) {
      const raw = (rawValue || '').trim()
      if (!raw) return baseArray
      const withoutTBD = baseArray.filter((v) => v !== 'TBD')
      const already = withoutTBD.some((v) => normalizeForCompare(v) === normalizeForCompare(raw))
      const next = already ? withoutTBD : [...withoutTBD, raw]
      return next.length > 0 ? next : ['TBD']
    }
    const roomRaw = roomInput.trim()
    const roomCity = roomCityInput.trim()
    const roomAlreadyExists = rooms.some((r) => normalizeForCompare(roomDisplayName(r)) === normalizeForCompare(roomRaw))
    const roomCombinedInput = roomRaw && roomCity && !roomAlreadyExists ? `${roomRaw} (${roomCity})` : roomRaw
    // trainerul scris dar neadaugat cu "+" : ii rezolvam numele (si compania)
    // la fel ca la "+", ca "Nume (Companie)" sa nu ajunga ca nume
    const typedTrainerEntry = trainerInput.trim() ? resolveTrainerEntry(trainerInput, trainerCompanyInput) : null
    const companiesByName = { ...pendingTrainerCompanies }
    if (typedTrainerEntry && typedTrainerEntry.company && !(typedTrainerEntry.existing && (typedTrainerEntry.existing.company || '').trim())) {
      companiesByName[normalizeForCompare(typedTrainerEntry.name)] = typedTrainerEntry.company
    }
    // tipul salilor noi: cele adaugate cu "+" + cea scrisa dar neadaugata inca
    const ownershipByRoom = { ...pendingRoomOwnership }
    if (roomRaw && !roomAlreadyExists) ownershipByRoom[normalizeForCompare(roomCombinedInput)] = roomOwnershipInput
    const effectiveTrainers = mergeArrayInput(form.trainers, typedTrainerEntry ? typedTrainerEntry.name : '')
    const effectiveRooms = mergeArrayInput(form.rooms, roomCombinedInput)
    if (trainerInput.trim() || roomRaw) {
      setForm((f) => ({ ...f, trainers: effectiveTrainers, rooms: effectiveRooms }))
      setTrainerInput('')
      setTrainerCompanyInput('')
      setRoomInput('')
      setRoomCityInput('')
      setRoomOwnershipInput(DEFAULT_OWNERSHIP)
    }

    setBusy(true)

    let trainerNames, roomNames, responsibleName
    try {
      trainerNames = await ensureTrainersList(effectiveTrainers, companiesByName)
      roomNames = await ensureRoomsList(effectiveRooms, ownershipByRoom)
      responsibleName = await ensureListValue('responsible_persons', responsiblePersons, form.responsible)
    } catch (err) {
      setError(friendlyDbError(err, 'Nu am putut adauga automat valoarea noua in lista.'))
      setBusy(false)
      return
    }

    try {
      const conflictMessages = []

      // curs anulat = nu mai ocupa sala/trainerul, deci nu mai are sens sa
      // il verificam impotriva altor cursuri
      if (!form.cancelled) {
        const roomConflict = await findRoomsConflict(roomNames)
        if (roomConflict) {
          conflictMessages.push(
            `Cel putin una dintre salile "${roomNames.join(', ')}" este deja rezervata in aceasta perioada de cursul "${roomConflict.name}" ` +
            `(${roomConflict.start_date} - ${roomConflict.end_date}${roomConflict.start_time ? `, ${roomConflict.start_time.slice(0, 5)}-${roomConflict.end_time?.slice(0, 5)}` : ''}).`
          )
        }

        const trainerConflict = await findTrainersConflict(trainerNames)
        if (trainerConflict) {
          conflictMessages.push(
            `Cel putin unul dintre trainerii "${trainerNames.join(', ')}" este deja programat in aceasta perioada la cursul "${trainerConflict.name}" ` +
            `(${trainerConflict.start_date} - ${trainerConflict.end_date}${trainerConflict.start_time ? `, ${trainerConflict.start_time.slice(0, 5)}-${trainerConflict.end_time?.slice(0, 5)}` : ''}).`
          )
        }
      }

      if (conflictMessages.length > 0) {
        setError(conflictMessages.join('\n') + '\nAlege alta sala/trainer sau alt interval.')
        setBusy(false)
        return
      }
    } catch (err) {
      setError(err.message || 'Nu am putut verifica disponibilitatea salii/trainerului.')
      setBusy(false)
      return
    }

    const payload = {
      ...form,
      trainers: trainerNames,
      rooms: roomNames,
      responsible: responsibleName,
      participants_count: form.participants_count ? Number(form.participants_count) : null,
      // ultima persoana care a atins acest curs, la orice salvare - stocat
      // direct ca email (nu doar UUID), ca sa fie afisabil fara alt query
      updated_by_email: user.email,
    }

    try {
      if (isEditing) {
        const { error } = await supabase.from('courses').update(payload).eq('id', course.id)
        if (error) throw error
      } else {
        // curs nou (inclusiv o clona) - autorul e chiar userul curent
        const { error } = await supabase.from('courses').insert({
          ...payload,
          created_by: user.id,
          created_by_email: user.email,
        })
        if (error) throw error
      }
      onSaved()
    } catch (err) {
      const rawMessage = err.message || ''
      const isRoomRace = err.code === '23P01' && rawMessage.includes('salile alese')
      const isTrainerRace = err.code === '23P01' && rawMessage.includes('trainerii alesi')
      if (isRoomRace) {
        setError(
          'Sala tocmai a fost rezervata de altcineva, chiar in acest interval (coliziune detectata la salvare, ' +
          'din doua programari simultane). Inchide fereastra, reincarca calendarul si alege alta sala sau alt interval.'
        )
      } else if (isTrainerRace) {
        setError(
          'Trainerul tocmai a fost programat de altcineva, chiar in acest interval (coliziune detectata la salvare, ' +
          'din doua programari simultane). Inchide fereastra, reincarca calendarul si alege alt trainer sau alt interval.'
        )
      } else {
        setError(rawMessage || 'Nu am putut salva cursul.')
      }
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete() {
    if (!confirm('Sigur vrei sa stergi acest curs?')) return
    setBusy(true)
    const { error } = await supabase.from('courses').delete().eq('id', course.id)
    setBusy(false)
    if (error) setError(error.message)
    else onSaved()
  }

  // Clonare: toate campurile raman identice cu cursul curent, in afara de
  // data de start/sfarsit (resetate la azi, cel mai simplu punct de
  // plecare - userul le ajusteaza dupa) si "Curs anulat" (o clona porneste
  // mereu activa, indiferent daca originalul era anulat). Nu se salveaza
  // nimic inca - transforma doar modalul intr-un "Adauga curs" precompletat,
  // userul apasa Salveaza cand e multumit de date.
  function handleClone() {
    const today = toISODate(new Date())
    setIsCloning(true)
    setForm((f) => ({
      ...f,
      start_date: today,
      end_date: today,
      trainers: [...f.trainers],
      rooms: [...f.rooms],
      cancelled: false,
    }))
    setSameDayCourse(true)
    setError('')
    setConflictWarning('')
  }

  // daca modalul a fost deschis direct in modul clona (butonul "Cloneaza
  // curs" de pe cardul de hover, nu cel din interiorul formularului),
  // declanseaza aceeasi logica de clonare imediat, o singura data
  useEffect(() => {
    if (initialCloneMode) handleClone()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>{isEditing ? 'Editeaza curs' : isCloning ? 'Curs clonat — completeaza datele' : 'Adauga curs'}</h2>
          <button className="icon-btn" onClick={onClose}>✕</button>
        </div>

        {isExistingCourse && (course.created_by_email || course.updated_by_email) && (
          <div className="course-audit-info">
            {course.created_by_email && <span>Adăugat de: {course.created_by_email}</span>}
            {course.updated_by_email && course.updated_by_email !== course.created_by_email && (
              <span> · Ultima modificare: {course.updated_by_email}</span>
            )}
          </div>
        )}

        <form onSubmit={handleSubmit} className="course-form">
          <label className="span-2">
            Denumire curs *
            <input required disabled={!canEdit} value={form.name} onChange={(e) => update('name', e.target.value)} />
          </label>

          {isEditing && (
            <label className="span-2 cancelled-toggle">
              <input
                type="checkbox"
                disabled={!canEdit}
                checked={form.cancelled}
                onChange={(e) => update('cancelled', e.target.checked)}
              />
              Curs anulat — ramane vizibil in calendar (marcat distinct), dar elibereaza salile si trainerii pentru alte cursuri
            </label>
          )}

          {/* blocul de sus, in doua coloane INDEPENDENTE (pe ecran lat): in
              stanga data/ora de start si de sfarsit, una sub alta; in dreapta
              Traineri si Sali. Fiecare coloana are inaltimea ei - Traineri si
              Sali isi schimba inaltimea (etichete, sugestii), iar datele nu
              mai ramaneau departate una de alta din cauza asta. Bifa "curs de
              o zi" sta in randul datei de start. */}
          <div className="dt-block">
            <div className="dt-left">
          <div className="dt-field">
            <span>Data + ora start *</span>
            <div className="datetime-row datetime-row-wide">
              <DateInputRO required disabled={!canEdit} value={form.start_date} onChange={updateStartDate} />
              <TimeInputRO disabled={!canEdit} value={form.start_time} onChange={(v) => update('start_time', v)} />
              <label className="same-day-inline">
                <input
                  type="checkbox"
                  disabled={!canEdit}
                  checked={sameDayCourse}
                  onChange={(e) => toggleSameDayCourse(e.target.checked)}
                />
                curs de o zi
              </label>
            </div>
          </div>
          <div className="dt-field">
            <span>Data + ora sfarsit *</span>
            <div className="datetime-row datetime-row-wide">
              <DateInputRO
                required
                disabled={!canEdit || sameDayCourse}
                value={form.end_date}
                onChange={(v) => update('end_date', v)}
              />
              <TimeInputRO disabled={!canEdit} value={form.end_time} onChange={(v) => update('end_time', v)} />
            </div>
          </div>
            </div>
            <div className="dt-right">
          <label>
            Traineri *
            <div className="trainer-tags">
              {form.trainers.map((t) => (
                <span key={t} className="trainer-tag">
                  {trainerChipLabel(t)}
                  {canEdit && (
                    <button type="button" onClick={() => removeTrainer(t)} aria-label={`Elimina ${t}`}>×</button>
                  )}
                </span>
              ))}
            </div>
            <div className="combo-field trainer-add-row trainer-add-row-stacked">
              <input
                list="trainer-options"
                disabled={!canEdit}
                autoComplete="off"
                value={trainerInput}
                onChange={(e) => onTrainerInputChange(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAddTrainer() } }}
                placeholder="adauga trainer..."
              />
              <input
                disabled={!canEdit || trainerCompanyLocked}
                autoComplete="off"
                value={trainerCompanyInput}
                onChange={(e) => setTrainerCompanyInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAddTrainer() } }}
                placeholder="companie (optional)"
                title={trainerCompanyLocked
                  ? 'Compania acestui trainer e deja completata - o poate corecta doar adminul, din Administrare'
                  : 'Compania / vendorul trainerului (informativ). Se salveaza odata cu trainerul nou, sau completeaza compania unui trainer existent care n-are una.'}
              />
              <button type="button" className="secondary-btn" onClick={handleAddTrainer} disabled={!canEdit || !trainerInput.trim()}>
                +
              </button>
            </div>
            <datalist id="trainer-options">
              {trainerOptions.map((n) => <option key={n} value={n} />)}
            </datalist>
            {fuzzyHint?.field === 'trainer' && (
              <FuzzySuggestion suggestion={fuzzyHint.suggestion} onAccept={acceptFuzzy} onDismiss={dismissFuzzy} />
            )}
          </label>

          <label>
            Sali *
            <div className="trainer-tags">
              {form.rooms.map((r) => (
                <span key={r} className="trainer-tag">
                  {r}
                  {canEdit && (
                    <button type="button" onClick={() => removeRoom(r)} aria-label={`Elimina ${r}`}>×</button>
                  )}
                </span>
              ))}
            </div>
            <div className="combo-field trainer-add-row">
              <input
                list="room-options"
                disabled={!canEdit}
                autoComplete="off"
                value={roomInput}
                onChange={(e) => setRoomInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAddRoom() } }}
                placeholder="adauga sala..."
                title="Adauga a doua sala (sau mai multe), pentru cursuri cu multi participanti care nu incap intr-o singura sala"
              />
              <input
                disabled={!canEdit}
                autoComplete="off"
                value={roomCityInput}
                onChange={(e) => setRoomCityInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAddRoom() } }}
                placeholder="oras (optional)"
                title="Daca sala e noua, poti preciza orasul - util cand exista mai multe sali cu acelasi nume, in orase diferite"
                style={{ maxWidth: 110 }}
              />
              <button
                type="button"
                className="secondary-btn"
                onClick={handleAddRoom}
                disabled={!canEdit || !roomInput.trim()}
                title="Adauga a doua sala"
              >
                +
              </button>
            </div>
            {canEdit && roomInput.trim() && !rooms.some((r) => normalizeForCompare(roomDisplayName(r)) === normalizeForCompare(roomInput.trim())) && (
              <div className="room-ownership-row" role="group" aria-label="Tip sala noua">
                <span className="room-ownership-label">Sala noua:</span>
                {OWNERSHIP_OPTIONS.slice().reverse().map((o) => (
                  <button
                    key={o.value}
                    type="button"
                    className={`room-ownership-btn ${roomOwnershipInput === o.value ? 'active' : ''}`}
                    aria-pressed={roomOwnershipInput === o.value}
                    onClick={() => setRoomOwnershipInput(o.value)}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            )}
            <datalist id="room-options">
              {roomNames.map((n) => <option key={n} value={n} />)}
            </datalist>
            {fuzzyHint?.field === 'room' && (
              <FuzzySuggestion suggestion={fuzzyHint.suggestion} onAccept={acceptFuzzy} onDismiss={dismissFuzzy} />
            )}
          </label>

            </div>
          </div>

          <label>
            Tip curs *
            <select required disabled={!canEdit} value={form.course_type || 'TBD'} onChange={(e) => update('course_type', e.target.value)}>
              {COURSE_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </label>

          <label>
            Nr. participanti
            <input type="number" min="0" disabled={!canEdit} value={form.participants_count || ''} onChange={(e) => update('participants_count', e.target.value)} />
          </label>

          <label>
            Grup participanti
            <input disabled={!canEdit} value={form.participants_group || ''} onChange={(e) => update('participants_group', e.target.value)} />
          </label>

          <label>
            Responsabil *
            <div className="combo-field">
              <input
                list="responsible-options"
                required
                disabled={!canEdit}
                autoComplete="off"
                value={form.responsible || ''}
                onChange={(e) => update('responsible', e.target.value)}
                onFocus={() => clearDefaultOnFocus('responsible', form.responsible)}
                onBlur={() => {
                  restoreDefaultOnBlur('responsible', form.responsible)
                  checkFuzzy('responsible', form.responsible, responsiblePersons.map((r) => r.name))
                }}
              />
            </div>
            <datalist id="responsible-options">
              {responsibleNames.map((n) => <option key={n} value={n} />)}
            </datalist>
            {fuzzyHint?.field === 'responsible' ? (
              <FuzzySuggestion suggestion={fuzzyHint.suggestion} onAccept={acceptFuzzy} onDismiss={dismissFuzzy} />
            ) : comboHint(form.responsible, responsiblePersons) && (
              <span className="combo-hint">{comboHint(form.responsible, responsiblePersons)}</span>
            )}
          </label>

          <label>
            Mail invitare
            <input disabled={!canEdit} value={form.invite_mail || ''} onChange={(e) => update('invite_mail', e.target.value)} />
          </label>

          <label>
            Catering
            <input disabled={!canEdit} value={form.catering || ''} onChange={(e) => update('catering', e.target.value)} />
          </label>

          <label>
            Arie curs / categorie
            <div className="combo-field">
              <input
                list="category-options"
                disabled={!canEdit}
                autoComplete="off"
                value={form.course_area || ''}
                onChange={(e) => update('course_area', e.target.value)}
                onBlur={() => checkFuzzy('course_area', form.course_area, categoryOptions)}
                placeholder="ex: Soft skills, Tehnic, Conformitate"
              />
            </div>
            <datalist id="category-options">
              {categoryOptions.map((c) => <option key={c} value={c} />)}
            </datalist>
            {fuzzyHint?.field === 'course_area' ? (
              <FuzzySuggestion suggestion={fuzzyHint.suggestion} onAccept={acceptFuzzy} onDismiss={dismissFuzzy} />
            ) : freeTextHint(form.course_area, categoryOptions) && (
              <span className="combo-hint">{freeTextHint(form.course_area, categoryOptions)}</span>
            )}
          </label>

          <label>
            Public tinta
            <div className="combo-field">
              <input
                list="audience-options"
                disabled={!canEdit}
                autoComplete="off"
                value={form.target_audience || ''}
                onChange={(e) => update('target_audience', e.target.value)}
                onBlur={() => checkFuzzy('target_audience', form.target_audience, audienceOptions)}
                placeholder="ex: Manageri, Noi angajati"
              />
            </div>
            <datalist id="audience-options">
              {audienceOptions.map((a) => <option key={a} value={a} />)}
            </datalist>
            {fuzzyHint?.field === 'target_audience' ? (
              <FuzzySuggestion suggestion={fuzzyHint.suggestion} onAccept={acceptFuzzy} onDismiss={dismissFuzzy} />
            ) : freeTextHint(form.target_audience, audienceOptions) && (
              <span className="combo-hint">{freeTextHint(form.target_audience, audienceOptions)}</span>
            )}
          </label>

          <label className="span-2">
            Observatii
            <textarea disabled={!canEdit} value={form.notes || ''} onChange={(e) => update('notes', e.target.value)} rows={2} />
          </label>

          {conflictWarning && <div className="form-warning span-2">⚠ {conflictWarning}</div>}
          {error && <div className="auth-error span-2">{error}</div>}

          <div className="modal-actions span-2">
            {isEditing && canDelete && (
              <button type="button" className="danger-btn" onClick={handleDelete} disabled={busy}>
                Sterge
              </button>
            )}
            {isEditing && (
              <button type="button" className="secondary-btn" onClick={handleClone} disabled={busy}>
                Cloneaza curs
              </button>
            )}
            <div className="spacer" />
            <button type="button" className="secondary-btn" onClick={onClose}>Anuleaza</button>
            {canEdit && (
              <button type="submit" disabled={busy}>{busy ? 'Se salveaza...' : 'Salveaza'}</button>
            )}
          </div>
        </form>
      </div>
    </div>
  )
}
