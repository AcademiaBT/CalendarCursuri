import { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { addMonths, subMonths, addWeeks, subWeeks, format } from 'date-fns'
import { supabase } from '../../supabaseClient'
import {
  buildMonthGrid,
  buildWeekDays,
  formatMonthTitle,
  toISODate,
  coursesForDay,
} from '../../utils/dateHelpers'
import { getBarStyle, getDurationStyle, DURATION_LEGEND, colorKeyFor, styleFromHex, DEFAULT_NEUTRAL_GRAY } from '../../utils/colors'
import { useAuth } from '../../contexts/AuthContext'
import CourseModal from './CourseModal'
import MonthGrid from './MonthGrid'
import WeekGrid, { DEFAULT_DAYS_BLOCK_WIDTH, DEFAULT_ATTR_COL_WIDTH, DEFAULT_ROW_HEIGHT } from './WeekGrid'
import HelpTooltip from '../HelpTooltip'
import LegendFilter, { INLINE_LIMIT } from './LegendFilter'
import { roomDisplayName, parseRoomDisplay } from '../../utils/roomDisplay'
import { normalizeForCompare } from '../../utils/fuzzyMatch'
import DateInputRO from '../DateInputRO'
import useNavbarOffset from '../../hooks/useNavbarOffset'
import { suppressNextGhostClick } from '../../utils/dragHelpers'

// Cate saptamani afisam stivuite, unele sub altele, in vizualizarea
// saptamanala - "Saptamana anterioara/urmatoare" muta toata fereastra cu o
// saptamana, ca un scroll continuu, la fel ca in modelul Excel.
const WEEKS_VISIBLE = 4
// cheia folosita in legenda/filtru pentru cursurile fara valoare la
// criteriul ales (responsabil TBD/gol, categorie goala)
const UNCLARIFIED_LEGEND_KEY = '__unclarified__'

// selectia din filtrul legendei (ce e ASCUNS, per mod de colorare) se retine
// in browserul userului si se reia la urmatoarea deschidere. Retinem ce e
// ascuns, nu ce e bifat: un responsabil nou apare astfel bifat implicit,
// nu ascuns din greseala.
const HIDDEN_LEGEND_STORAGE_PREFIX = 'calendarHiddenLegend:'
function loadHiddenLegend(mode) {
  try {
    const raw = window.localStorage.getItem(HIDDEN_LEGEND_STORAGE_PREFIX + mode)
    const parsed = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed : [])
  } catch {
    return new Set()
  }
}
function saveHiddenLegend(mode, keys) {
  try {
    window.localStorage.setItem(HIDDEN_LEGEND_STORAGE_PREFIX + mode, JSON.stringify([...keys]))
  } catch {
    // browser fara stocare locala (ex: fereastra privata) - filtrul merge, doar nu se retine
  }
}

// filtrul separat "Oras" are propriul set de chei ascunse, retinut in browser
// (aceeasi stocare ca la legenda, sub o cheie proprie)
const CITY_STORAGE_MODE = '__cities__'
const NO_CITY_KEY = '__no_city__'

export default function CalendarPage() {
  const { profile, updatePreferences, bumpTbdRefresh } = useAuth()
  const location = useLocation()
  const navigate = useNavigate()
  // centrul barei de meniu, pentru pastila "Se incarca cursurile..." - la
  // fel ca alerta TBD (fixa, centrata pe bara), ca sa nu impinga tabelul de
  // dedesubt in jos la fiecare comutare rapida de luna/saptamana
  const { center: navbarCenter } = useNavbarOffset()

  // sincronizarea scroll-ului orizontal intre saptamani (vizualizarea
  // Saptamanal): fiecare bloc de saptamana isi inregistreaza aici propriul
  // container de scroll; cand oricare dintre ele (sau bara generala de jos)
  // se misca, toate celelalte sunt aduse la aceeasi pozitie - un singur
  // scroll "vizual", desi tehnic sunt containere separate.
  const weekScrollNodes = useRef({})
  const masterScrollRef = useRef(null)
  const [masterScrollWidth, setMasterScrollWidth] = useState(0)

  function registerWeekScroll(key, node) {
    if (node) weekScrollNodes.current[key] = node
    else delete weekScrollNodes.current[key]
  }

  function syncFromWeek(sourceKey, scrollLeft) {
    if (masterScrollRef.current && masterScrollRef.current.scrollLeft !== scrollLeft) {
      masterScrollRef.current.scrollLeft = scrollLeft
    }
    Object.entries(weekScrollNodes.current).forEach(([key, node]) => {
      if (key !== sourceKey && node && node.scrollLeft !== scrollLeft) node.scrollLeft = scrollLeft
    })
  }

  function syncFromMaster(scrollLeft) {
    Object.values(weekScrollNodes.current).forEach((node) => {
      if (node && node.scrollLeft !== scrollLeft) node.scrollLeft = scrollLeft
    })
  }
  const [viewMode, setViewMode] = useState('month') // 'month' | 'week'
  const [anchorDate, setAnchorDate] = useState(new Date())
  const [courses, setCourses] = useState([])
  const [loading, setLoading] = useState(true)
  const [modalState, setModalState] = useState(null) // { initialDate } | { course } | null
  const [hoverInfo, setHoverInfo] = useState(null) // { course, top, left } | null
  const [hoveredCourseId, setHoveredCourseId] = useState(null) // pentru highlight/glow pe curs in tot calendarul
  const [dayDetail, setDayDetail] = useState(null) // Date | null - ziua pentru care aratam lista completa
  // toti responsabilii activi (din Administrare) - filtrul din legenda ii arata
  // pe TOTI, nu doar pe cei care au cursuri in perioada afisata
  const [activeResponsibles, setActiveResponsibles] = useState([])
  // { [nume trainer]: companie } - pentru cardul de hover
  const [trainerCompanies, setTrainerCompanies] = useState({})
  // salile din Administrare ({ name, city }) - pentru filtrul dupa orasul salii
  const [allRooms, setAllRooms] = useState([])

  useEffect(() => {
    supabase.from('responsible_persons').select('name, active').then(({ data }) => {
      setActiveResponsibles((data || []).filter((r) => r.active && r.name && r.name !== 'TBD').map((r) => r.name))
    })
    supabase.from('rooms').select('name, city').then(({ data }) => setAllRooms(data || []))
    supabase.from('trainers').select('name, company').then(({ data }) => {
      const map = {}
      ;(data || []).forEach((t) => { if (t.company && t.company.trim()) map[t.name] = t.company.trim() })
      setTrainerCompanies(map)
    })
  }, [])

  // click pe un curs din alerta TBD (montata global, in App.jsx) navigheaza
  // aici si trimite cursul de editat prin router state - il preluam si
  // deschidem modalul, apoi curatam state-ul, ca sa nu se redeschida la
  // urmatoarea navigare inapoi pe aceasta pagina
  useEffect(() => {
    if (location.state?.editCourse) {
      setModalState({ course: location.state.editCourse })
      navigate('.', { replace: true, state: null })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state])

  // Latimile coloanelor din vizualizarea saptamanala - comune tuturor
  // blocurilor stivuite (redimensionezi o data, se aplica peste tot).
  // Pornesc din profilul Supabase (persistente, pe orice dispozitiv) si se
  // salveaza automat, la scurt timp dupa ce te opresti din tras un maner.
  const [daysBlockWidth, setDaysBlockWidth] = useState(profile?.week_days_block_width || DEFAULT_DAYS_BLOCK_WIDTH)
  const [attrColWidths, setAttrColWidths] = useState(profile?.week_attr_col_widths || {})
  const [rowHeight, setRowHeight] = useState(profile?.week_row_height || DEFAULT_ROW_HEIGHT)
  const [layoutSaveError, setLayoutSaveError] = useState(null)
  const widthsMounted = useRef(false)

  function handleAttrColWidthChange(key, width) {
    setAttrColWidths((prev) => ({ ...prev, [key]: width }))
  }

  function adjustRowHeight(delta) {
    setRowHeight((prev) => Math.min(72, Math.max(16, (prev || DEFAULT_ROW_HEIGHT) + delta)))
  }

  // Redimensionare inaltime randuri prin tragere verticala - acelasi
  // mecanism (Pointer Events) ca la coloanele redimensionabile.
  function handleRowHeightDrag(e) {
    e.preventDefault()
    const startY = e.clientY
    const startHeight = rowHeight || DEFAULT_ROW_HEIGHT
    let moved = false

    function cleanup() {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('blur', onWindowBlur)
      // vezi comentariul din dragHelpers.js - fara asta, daca dai drumul la
      // mouse peste o bara de curs, se deschidea accidental editarea ei
      if (moved) suppressNextGhostClick()
    }
    function onPointerMove(moveEvent) {
      moved = true
      const dy = moveEvent.clientY - startY
      setRowHeight(Math.min(72, Math.max(16, startHeight + dy)))
    }
    function onPointerUp() {
      cleanup()
    }
    // daca mouse-ul e eliberat in afara ferestrei browserului, "pointerup"
    // nu mai ajunge niciodata la pagina - tratam pierderea focusului
    // ferestrei ca sfarsitul drag-ului (vezi acelasi fix in WeekGrid.jsx)
    function onWindowBlur() {
      cleanup()
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('blur', onWindowBlur)
  }

  useEffect(() => {
    // sare peste salvarea de la incarcarea initiala a paginii - salveaza
    // doar dupa o modificare reala, facuta de user
    if (!widthsMounted.current) {
      widthsMounted.current = true
      return
    }
    const timeout = setTimeout(async () => {
      const { error } = await updatePreferences({
        week_days_block_width: Math.round(daysBlockWidth),
        week_attr_col_widths: attrColWidths,
        week_row_height: Math.round(rowHeight),
      })
      if (error) {
        console.error('Nu am putut salva dimensiunile calendarului:', error.message)
        setLayoutSaveError(error.message)
      } else {
        setLayoutSaveError(null)
      }
    }, 800)
    return () => clearTimeout(timeout)
  }, [daysBlockWidth, attrColWidths, rowHeight])

  // Preferintele de afisare vin din profilul Supabase al userului (aceleasi
  // pe orice dispozitiv), cu valori implicite rezonabile daca nu s-au
  // configurat inca (profil abia creat).
  const barFields = profile?.week_bar_fields || ['time']
  const attrColumns = profile?.week_attribute_columns || ['interval', 'trainer', 'room', 'responsible']
  const colorPrefs = {
    colorMode: profile?.color_mode || 'duration',
    customColors: profile?.custom_colors || {},
  }

  // valorile distincte prezente printre cursurile afisate acum, folosite ca
  // sa desenam legenda cu adevarat (nu doar text) pentru Responsabil/Categorie.
  // "TBD" (responsabil neclarificat) nu e o valoare reala de legenda - vezi
  // hasUnclarified mai jos, care semnaleaza separat cazul acesta.
  const legendValues = useMemo(() => {
    if (colorPrefs.colorMode === 'responsible') {
      // toti responsabilii activi + cei care apar pe cursuri (ex: un
      // responsabil dezactivat, dar cu cursuri in perioada afisata)
      return [...new Set([...activeResponsibles, ...courses.map((c) => c.responsible).filter((r) => r && r !== 'TBD')])]
        .sort((a, b) => a.localeCompare(b, 'ro'))
    }
    if (colorPrefs.colorMode === 'category') {
      return [...new Set(courses.map((c) => c.course_area).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ro'))
    }
    return []
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courses, colorPrefs.colorMode, activeResponsibles])

  // cate cursuri are fiecare valoare din legenda in perioada afisata (pentru
  // estomparea valorilor fara cursuri si pentru numaratorul din panou)
  const legendCountsInView = useMemo(() => {
    const counts = {}
    courses.forEach((c) => {
      const key = colorPrefs.colorMode === 'responsible' ? c.responsible : c.course_area
      if (key) counts[key] = (counts[key] || 0) + 1
    })
    return counts
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courses, colorPrefs.colorMode])

  // true daca exista cursuri fara valoare pentru criteriul ales (responsabil
  // TBD, sau categorie necompletata) - acestea se coloreaza dupa durata, cu
  // bordura punctata (vezi getBarStyle) - legenda explica separat conventia
  const hasUnclarified = useMemo(() => {
    if (colorPrefs.colorMode === 'responsible') return courses.some((c) => !c.responsible || c.responsible === 'TBD')
    if (colorPrefs.colorMode === 'category') return courses.some((c) => !c.course_area)
    return false
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courses, colorPrefs.colorMode])

  // Filtrare prin click pe legenda: fiecare element (durata/responsabil/
  // categorie/neclarificat) e un checkbox - bifat implicit (arata tot),
  // debifarea ascunde acele cursuri din calendar (Lunar + Saptamanal +
  // lista de detalii pe zi). Tine minte doar cheile ASCUNSE, ca sa nu
  // trebuiasca sa cunoastem dinainte toate valorile posibile.
  const [hiddenLegendKeys, setHiddenLegendKeys] = useState(() => loadHiddenLegend(colorPrefs.colorMode))

  // fiecare criteriu de colorare (Durata/Responsabil/Categorie) are propriul
  // filtru - valorile din legenda sunt complet diferite intre ele. La
  // schimbarea criteriului incarcam filtrul retinut pentru acel criteriu.
  useEffect(() => {
    setHiddenLegendKeys(loadHiddenLegend(colorPrefs.colorMode))
  }, [colorPrefs.colorMode])

  // orice modificare a filtrului se si retine (pentru criteriul curent)
  function applyHiddenLegend(next) {
    setHiddenLegendKeys(next)
    saveHiddenLegend(colorPrefs.colorMode, next)
  }

  function legendKeyFor(course) {
    if (colorPrefs.colorMode === 'responsible') {
      return course.responsible && course.responsible !== 'TBD' ? course.responsible : UNCLARIFIED_LEGEND_KEY
    }
    if (colorPrefs.colorMode === 'category') {
      return course.course_area || UNCLARIFIED_LEGEND_KEY
    }
    return getDurationStyle(course.start_date, course.end_date).key
  }

  function toggleLegendKey(key) {
    const next = new Set(hiddenLegendKeys)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    applyHiddenLegend(next)
  }

  // toate cheile din legenda curenta (indiferent de mod) - folosite de
  // link-ul "ascunde tot" / "arata tot"
  const allLegendKeys = useMemo(() => {
    if (colorPrefs.colorMode === 'duration') return DURATION_LEGEND.map((l) => l.key)
    return [...(hasUnclarified ? [UNCLARIFIED_LEGEND_KEY] : []), ...legendValues]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colorPrefs.colorMode, legendValues, hasUnclarified])

  function hideAllLegend() {
    applyHiddenLegend(new Set(allLegendKeys))
  }
  function showAllLegend() {
    applyHiddenLegend(new Set())
  }
  // peste INLINE_LIMIT valori, legenda trece pe butonul cu panou (care are
  // propriile "bifeaza tot / sterge tot"), deci link-ul general nu mai apare
  const legendUsesPanel = colorPrefs.colorMode !== 'duration' && legendValues.length > INLINE_LIMIT
  // stil (culoare) pentru o valoare din legenda
  function legendStyleFor(value) {
    const hex = colorPrefs.customColors[colorKeyFor(colorPrefs.colorMode, value)] || DEFAULT_NEUTRAL_GRAY
    return styleFromHex(hex)
  }

  // ---------- filtrul separat "Oras" ----------
  // toate orasele salilor din Administrare (nu doar cele cu cursuri in perioada)
  const cityValues = useMemo(() => {
    const seen = new Map()
    allRooms.forEach((r) => {
      const city = (r.city || '').trim()
      if (city) seen.set(normalizeForCompare(city), seen.get(normalizeForCompare(city)) || city)
    })
    return [...seen.values()].sort((a, b) => a.localeCompare(b, 'ro'))
  }, [allRooms])

  const [hiddenCityKeys, setHiddenCityKeys] = useState(() => loadHiddenLegend(CITY_STORAGE_MODE))
  function applyHiddenCities(next) {
    setHiddenCityKeys(next)
    saveHiddenLegend(CITY_STORAGE_MODE, next)
  }
  function toggleCityKey(key) {
    const next = new Set(hiddenCityKeys)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    applyHiddenCities(next)
  }

  // "Nume (Oras)" -> oras canonic (cel din Administrare); salile Online / TBD /
  // fara oras nu au oras. Un curs poate avea mai multe sali, deci mai multe orase.
  const cityOfRoom = useMemo(() => {
    const byDisplay = new Map()
    allRooms.forEach((r) => byDisplay.set(normalizeForCompare(roomDisplayName(r)), (r.city || '').trim()))
    const canonical = new Map(cityValues.map((c) => [normalizeForCompare(c), c]))
    return (roomText) => {
      const key = normalizeForCompare(roomText)
      const raw = byDisplay.has(key) ? byDisplay.get(key) : (parseRoomDisplay(roomText).city || '').trim()
      return raw ? canonical.get(normalizeForCompare(raw)) || raw : ''
    }
  }, [allRooms, cityValues])

  const citiesOfCourse = (course) => {
    const out = new Set()
    ;(course.rooms || []).forEach((r) => {
      if (!r || r === 'TBD' || r === 'Online') return
      const city = cityOfRoom(r)
      if (city) out.add(city)
    })
    return out
  }

  // cate cursuri are fiecare oras in perioada afisata (+ cursurile fara oras)
  const { cityCountsInView, noCityInView } = useMemo(() => {
    const counts = {}
    let noCity = 0
    courses.forEach((c) => {
      const cities = citiesOfCourse(c)
      if (cities.size === 0) noCity += 1
      cities.forEach((city) => { counts[city] = (counts[city] || 0) + 1 })
    })
    return { cityCountsInView: counts, noCityInView: noCity }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courses, cityOfRoom])

  const cityStyleFor = () => styleFromHex(DEFAULT_NEUTRAL_GRAY)

  // cursurile efectiv afisate in calendar, dupa filtrul din legenda -
  // legendValues/hasUnclarified de mai sus raman calculate din "courses"
  // (nefiltrat), ca butoanele sa nu dispara din legenda cand le debifezi
  // Orasul: un curs se vede daca cel putin una din salile lui e intr-un oras
  // bifat; cursurile fara oras (TBD / Online / sala fara oras) se vad cat timp
  // "Fara oras" e bifat.
  const visibleCourses = useMemo(() => {
    if (hiddenLegendKeys.size === 0 && hiddenCityKeys.size === 0) return courses
    return courses.filter((c) => {
      if (hiddenLegendKeys.size > 0 && hiddenLegendKeys.has(legendKeyFor(c))) return false
      if (hiddenCityKeys.size > 0) {
        const cities = [...citiesOfCourse(c)]
        const shown = cities.length === 0
          ? !hiddenCityKeys.has(NO_CITY_KEY)
          : cities.some((city) => !hiddenCityKeys.has(city))
        if (!shown) return false
      }
      return true
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [courses, hiddenLegendKeys, hiddenCityKeys, colorPrefs.colorMode, cityOfRoom])

  // schimbarea modului de colorare direct din Calendar - se salveaza imediat
  // (aceeasi preferinta ca in Setari, profile.color_mode, sincronizata pe
  // orice dispozitiv)
  function handleColorModeChange(e) {
    updatePreferences({ color_mode: e.target.value })
  }

  const monthGrid = useMemo(() => buildMonthGrid(anchorDate), [anchorDate])

  const weeksToShow = useMemo(
    () => Array.from({ length: WEEKS_VISIBLE }, (_, i) => buildWeekDays(addWeeks(anchorDate, i))),
    [anchorDate]
  )

  // intervalul vizibil difera dupa mod: toata grila lunara, sau cele N saptamani stivuite
  const rangeStart = viewMode === 'month' ? toISODate(monthGrid[0].date) : toISODate(weeksToShow[0][0])
  const rangeEnd = viewMode === 'month'
    ? toISODate(monthGrid[monthGrid.length - 1].date)
    : toISODate(weeksToShow[weeksToShow.length - 1][6])

  const hoverClearTimeout = useRef(null)
  const hoverShowTimeout = useRef(null)

  // masoara latimea totala de scroll a primei saptamani cu continut - toate
  // saptamanile impart aceleasi latimi de coloane, deci una singura e
  // suficienta ca reper pentru bara generala de scroll. Se remasoara ori de
  // cate ori ceva ce afecteaza latimea se schimba (coloane redimensionate,
  // coloane de atribute activate/dezactivate, numarul de saptamani afisate).
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      const firstNode = Object.values(weekScrollNodes.current)[0]
      if (firstNode) setMasterScrollWidth(firstNode.scrollWidth)
    })
    return () => cancelAnimationFrame(raf)
  }, [daysBlockWidth, attrColWidths, attrColumns, weeksToShow, viewMode])

  // Doua lucruri separate la hover pe un curs:
  //  - evidentierea pe durata cursului (toate zilele lui, in Lunar si
  //    Saptamanal) apare INSTANT - ca sa vezi imediat pe cate zile se intinde
  //  - chipul cu detalii apare abia dupa 2 secunde de stationare, nu instant -
  //    poti trece rapid peste mai multe cursuri fara sa-ti sara un chip in fata
  // Capturam pozitia ACUM (evenimentul React e golit imediat dupa ce iese
  // functia, nu mai e valid in interiorul lui setTimeout).
  function showHoverDetails(e, course) {
    clearTimeout(hoverClearTimeout.current)
    clearTimeout(hoverShowTimeout.current)
    setHoveredCourseId(course.id)
    // chipul de detalii al ALTUI curs nu trebuie sa ramana pe ecran cat timp
    // esti cu mouse-ul pe un curs nou (ar parea ca apartine lui)
    setHoverInfo((current) => (current && current.course.id === course.id ? current : null))
    const rect = e.currentTarget.getBoundingClientRect()
    hoverShowTimeout.current = setTimeout(() => {
      const popoverWidth = 250
      let left = rect.left
      if (left + popoverWidth > window.innerWidth - 10) {
        left = window.innerWidth - popoverWidth - 10
      }
      let top = rect.bottom + 6
      if (top + 180 > window.innerHeight) {
        top = rect.top - 6 - 180
      }
      setHoverInfo({ course, top, left })
    }, 2000)
  }

  // mica intarziere (nu instant) la ascundere, anulabila - ca userul sa
  // poata muta mouse-ul de pe bara/eticheta CATRE popover (ex: ca sa dea
  // click pe "Cloneaza curs") fara ca popover-ul sa dispara chiar inainte
  // sa ajunga acolo. Anuleaza si aparitia programata, daca mouse-ul pleaca
  // inainte sa treaca cele 2 secunde - altfel ar aparea oricum, cu intarziere.
  function clearHover() {
    clearTimeout(hoverShowTimeout.current)
    clearTimeout(hoverClearTimeout.current)
    hoverClearTimeout.current = setTimeout(() => {
      setHoverInfo(null)
      setHoveredCourseId(null)
    }, 200)
  }
  function cancelHoverClear() {
    clearTimeout(hoverClearTimeout.current)
  }

  const loadCourses = useCallback(async () => {
    setLoading(true)
    const { data, error } = await supabase
      .from('courses')
      .select('*')
      .lte('start_date', rangeEnd)
      .gte('end_date', rangeStart)
      .order('start_time', { ascending: true })
    if (!error) setCourses(data || [])
    setLoading(false)
  }, [rangeStart, rangeEnd])

  useEffect(() => {
    loadCourses()
  }, [loadCourses])

  function goToPrevious() {
    setAnchorDate((d) => (viewMode === 'month' ? subMonths(d, 1) : subWeeks(d, 1)))
  }
  function goToNext() {
    setAnchorDate((d) => (viewMode === 'month' ? addMonths(d, 1) : addWeeks(d, 1)))
  }

  const weekRangeTitle = `${format(weeksToShow[0][0], 'd MMM')} – ${format(weeksToShow[weeksToShow.length - 1][6], 'd MMM yyyy')}`

  return (
    <div className={`calendar-page ${viewMode === 'month' ? 'calendar-page-month' : 'calendar-page-week'}`}>
      <div className="calendar-toolbar">
        <button onClick={goToPrevious}>← {viewMode === 'month' ? 'Luna anterioara' : 'Saptamana anterioara'}</button>
        <button onClick={goToNext}>{viewMode === 'month' ? 'Luna urmatoare' : 'Saptamana urmatoare'} →</button>
        <button className="secondary-btn" onClick={() => setAnchorDate(new Date())}>Azi</button>
        <h2>{viewMode === 'month' ? formatMonthTitle(anchorDate) : weekRangeTitle}</h2>
        <label className="jump-to-date">
          <span>Salt la</span>
          <DateInputRO
            value=""
            onChange={(iso) => {
              if (!iso) return
              // "T00:00:00" evita ca data aleasa sa "alunece" cu o zi in
              // urma, in functie de fusul orar - parsam explicit ca ora
              // locala, nu UTC (vezi discutia anterioara despre acest bug)
              const parsed = new Date(`${iso}T00:00:00`)
              if (!isNaN(parsed)) setAnchorDate(parsed)
            }}
          />
        </label>

        <div className="view-mode-toggle">
          <button
            className={viewMode === 'month' ? 'view-mode-active' : ''}
            onClick={() => setViewMode('month')}
          >
            Lunar
          </button>
          <button
            className={viewMode === 'week' ? 'view-mode-active' : ''}
            onClick={() => setViewMode('week')}
          >
            Saptamanal
          </button>
        </div>

        {viewMode === 'week' && (
          <div className="row-height-control">
            <span className="row-height-label">Randuri</span>
            <button className="reorder-btn" onClick={() => adjustRowHeight(-6)} disabled={rowHeight <= 16}>−</button>
            <span
              className="row-height-drag-handle"
              onPointerDown={handleRowHeightDrag}
              onClick={(e) => e.stopPropagation()}
              title="Trage in sus/jos pentru a ajusta inaltimea randurilor"
            >
              ⠿
            </span>
            <button className="reorder-btn" onClick={() => adjustRowHeight(6)} disabled={rowHeight >= 72}>+</button>
            <HelpTooltip text="+/- sau click si drag pe 6 puncte pentru a mari/micsora inaltimea randurilor" />
          </div>
        )}

        <button className="add-course-btn" onClick={() => setModalState({ initialDate: new Date() })}>
          + Adauga curs
        </button>
      </div>

      <div className="legend">
        <label className="legend-mode-select">
          <span>Culoare dupa</span>
          <select value={colorPrefs.colorMode} onChange={handleColorModeChange}>
            <option value="duration">Durata cursului</option>
            <option value="responsible">Responsabil</option>
            <option value="category">Categorie (arie)</option>
          </select>
        </label>

        {allLegendKeys.length > 0 && !legendUsesPanel && (
          <label className="legend-item legend-select-all" title="Arata/ascunde tot dintr-o data">
            <input
              type="checkbox"
              checked={hiddenLegendKeys.size === 0}
              onChange={() => (hiddenLegendKeys.size > 0 ? showAllLegend() : hideAllLegend())}
            />
            {hiddenLegendKeys.size > 0 ? 'arată tot' : 'ascunde tot'}
          </label>
        )}

        {colorPrefs.colorMode === 'duration' ? (
          DURATION_LEGEND.map((l) => (
            <label
              key={l.key}
              className="legend-item legend-item-checkbox legend-pill"
              style={{ background: l.bg, borderColor: l.border, color: '#20263a' }}
            >
              <input
                type="checkbox"
                checked={!hiddenLegendKeys.has(l.key)}
                onChange={() => toggleLegendKey(l.key)}
              />
              {l.label}
            </label>
          ))
        ) : (
          <LegendFilter
            label={colorPrefs.colorMode === 'responsible' ? 'Responsabili' : 'Categorii'}
            values={legendValues}
            hiddenKeys={hiddenLegendKeys}
            onToggle={toggleLegendKey}
            onSetHidden={applyHiddenLegend}
            styleFor={legendStyleFor}
            countsInView={legendCountsInView}
            fadeEmpty={colorPrefs.colorMode === 'responsible'}
            unclarifiedKey={UNCLARIFIED_LEGEND_KEY}
            hasUnclarified={hasUnclarified}
          />
        )}

        {/* filtru separat dupa orasul salii - la fel ca cel pentru responsabili */}
        {cityValues.length <= INLINE_LIMIT && <span className="legend-item legend-note legend-city-label">Oraș:</span>}
        <LegendFilter
          label="Orașe"
          values={cityValues}
          hiddenKeys={hiddenCityKeys}
          onToggle={toggleCityKey}
          onSetHidden={applyHiddenCities}
          styleFor={cityStyleFor}
          countsInView={cityCountsInView}
          fadeEmpty
          unclarifiedKey={NO_CITY_KEY}
          hasUnclarified
          unclarifiedLabel="Fără oraș"
          unclarifiedEmpty={noCityInView === 0}
        />
      </div>

      {loading && (
        <div className="calendar-loading-badge" style={{ top: navbarCenter }}>
          Se încarcă cursurile...
        </div>
      )}
      {layoutSaveError && (
        <div className="auth-error" style={{ marginBottom: 10 }}>
          Nu am putut salva dimensiunile alese ({layoutSaveError}). Cel mai probabil trebuie rulat
          din nou <code>schema.sql</code> în Supabase (SQL Editor) — vezi coloanele <code>week_days_block_width</code>,
          {' '}<code>week_attr_col_widths</code>, <code>week_row_height</code> din tabelul <code>profiles</code>.
        </div>
      )}

      {viewMode === 'month' ? (
        <MonthGrid
          grid={monthGrid}
          courses={visibleCourses}
          colorPrefs={colorPrefs}
          hoveredCourseId={hoveredCourseId}
          onDayClick={(date) => setModalState({ initialDate: date })}
          onCourseClick={(course) => setModalState({ course })}
          onCourseHover={showHoverDetails}
          onCourseLeave={clearHover}
          onMoreClick={(date) => setDayDetail(date)}
        />
      ) : (
        <div className="week-stack">
          {weeksToShow.map((weekDays) => {
            const weekKey = toISODate(weekDays[0])
            return (
              <WeekGrid
                key={weekKey}
                weekDays={weekDays}
                courses={visibleCourses}
                barFields={barFields}
                colorPrefs={colorPrefs}
                attrColumns={attrColumns}
                hoveredCourseId={hoveredCourseId}
                daysBlockWidth={daysBlockWidth}
                attrColWidths={attrColWidths}
                rowHeight={rowHeight}
                onDaysBlockWidthChange={setDaysBlockWidth}
                onAttrColWidthChange={handleAttrColWidthChange}
                onDayHeaderClick={(date) => setModalState({ initialDate: date })}
                onCourseClick={(course) => setModalState({ course })}
                onInlineUpdated={loadCourses}
                onCourseHover={showHoverDetails}
                onCourseLeave={clearHover}
                filtersActive={hiddenLegendKeys.size > 0 || hiddenCityKeys.size > 0}
                scrollRef={(node) => registerWeekScroll(weekKey, node)}
                onScrollSync={(scrollLeft) => syncFromWeek(weekKey, scrollLeft)}
              />
            )
          })}
          {masterScrollWidth > 0 && (
            <div className="week-master-scrollbar-wrap">
              <div
                className="week-master-scrollbar"
                ref={masterScrollRef}
                onScroll={(e) => syncFromMaster(e.currentTarget.scrollLeft)}
              >
                <div style={{ width: masterScrollWidth, height: 1 }} />
              </div>
            </div>
          )}
        </div>
      )}

      {hoverInfo && (
        <div
          className="course-hover-popover"
          style={{ top: hoverInfo.top, left: hoverInfo.left }}
          onMouseEnter={cancelHoverClear}
          onMouseLeave={clearHover}
        >
          <div className="popover-title">{hoverInfo.course.name}</div>
          {hoverInfo.course.cancelled && (
            <div className="popover-row"><span className="cancelled-badge">ANULAT</span></div>
          )}
          <div className="popover-row">
            <strong>Perioada:</strong> {hoverInfo.course.start_date} → {hoverInfo.course.end_date}
          </div>
          {hoverInfo.course.start_time && (
            <div className="popover-row">
              <strong>Interval:</strong> {hoverInfo.course.start_time.slice(0, 5)}-{hoverInfo.course.end_time?.slice(0, 5)}
            </div>
          )}
          {hoverInfo.course.trainers?.length > 0 && (
            <div className="popover-row"><strong>Traineri:</strong> {hoverInfo.course.trainers.map((t) => (trainerCompanies[t] ? `${t} (${trainerCompanies[t]})` : t)).join(', ')}</div>
          )}
          {hoverInfo.course.rooms?.length > 0 && (
            <div className="popover-row"><strong>Sali:</strong> {hoverInfo.course.rooms.join(', ')}</div>
          )}
          {(hoverInfo.course.target_audience || hoverInfo.course.participants_count) && (
            <div className="popover-row">
              <strong>Public tinta:</strong> {hoverInfo.course.target_audience || '—'}
              {hoverInfo.course.participants_count ? ` (${hoverInfo.course.participants_count})` : ''}
            </div>
          )}
          {hoverInfo.course.course_type && (
            <div className="popover-row"><strong>Tip:</strong> {hoverInfo.course.course_type}</div>
          )}
          {hoverInfo.course.responsible && (
            <div className="popover-row"><strong>Responsabil:</strong> {hoverInfo.course.responsible}</div>
          )}
          {(hoverInfo.course.created_by_email || hoverInfo.course.updated_by_email) && (
            <div className="popover-audit">
              {hoverInfo.course.created_by_email && <div>Adăugat de: {hoverInfo.course.created_by_email}</div>}
              {hoverInfo.course.updated_by_email && hoverInfo.course.updated_by_email !== hoverInfo.course.created_by_email && (
                <div>Ultima modificare: {hoverInfo.course.updated_by_email}</div>
              )}
            </div>
          )}
          <div className="popover-actions">
            <button
              type="button"
              className="popover-edit-btn"
              onClick={() => {
                const course = hoverInfo.course
                clearTimeout(hoverClearTimeout.current)
                setHoverInfo(null)
                setHoveredCourseId(null)
                setModalState({ course })
              }}
            >
              Editeaza curs
            </button>
            <button
              type="button"
              className="popover-clone-btn"
              onClick={() => {
                const course = hoverInfo.course
                clearTimeout(hoverClearTimeout.current)
                setHoverInfo(null)
                setHoveredCourseId(null)
                setModalState({ course, initialCloneMode: true })
              }}
            >
              Cloneaza curs
            </button>
          </div>
        </div>
      )}

      {dayDetail && (
        <div className="modal-backdrop" onClick={() => setDayDetail(null)}>
          <div className="modal-card day-detail-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Cursuri – {format(dayDetail, 'dd/MM/yyyy')}</h2>
              <button className="icon-btn" onClick={() => setDayDetail(null)}>✕</button>
            </div>
            <div className="day-detail-list">
              {coursesForDay(visibleCourses, dayDetail).map((c) => {
                const style = getBarStyle(c, colorPrefs)
                return (
                  <div
                    key={c.id}
                    className={`day-detail-item ${style.cancelled ? 'day-detail-item-cancelled' : ''}`}
                    style={{ borderLeft: `4px solid ${style.border}` }}
                    onClick={() => {
                      setDayDetail(null)
                      setModalState({ course: c })
                    }}
                  >
                    <div className="day-detail-item-title" style={style.unclarified ? { color: style.text } : undefined}>
                      <strong>{c.start_time?.slice(0, 5) || ''}</strong> {c.name}
                      {style.cancelled && <span className="cancelled-badge">ANULAT</span>}
                      {style.unclarified && <span className="unclarified-badge">TBD</span>}
                    </div>
                    <div className="day-detail-item-sub">
                      {(c.trainers || []).join(', ') || '—'} · {(c.rooms || []).join(', ') || '—'}
                    </div>
                  </div>
                )
              })}
            </div>
            <div className="modal-actions">
              <div className="spacer" />
              <button
                className="secondary-btn"
                onClick={() => {
                  const clickedDate = dayDetail
                  setDayDetail(null)
                  setModalState({ initialDate: clickedDate })
                }}
              >
                + Adauga curs in aceasta zi
              </button>
            </div>
          </div>
        </div>
      )}

      {modalState && (
        <CourseModal
          initialDate={modalState.initialDate}
          course={modalState.course}
          initialCloneMode={modalState.initialCloneMode}
          onClose={() => setModalState(null)}
          onSaved={() => {
            setModalState(null)
            loadCourses()
            bumpTbdRefresh()
          }}
        />
      )}
    </div>
  )
}
