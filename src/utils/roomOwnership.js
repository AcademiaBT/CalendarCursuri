// Tipul unei sali: PROPRIE (a firmei) sau EXTERNA (externalizata / inchiriata).
// In baza de date e text in coloana rooms.ownership, cu valorile 'proprie' /
// 'externa' (fara diacritice, ca restul valorilor din aplicatie). Orice sala
// noua e 'externa' implicit - salile proprii sunt putine si se marcheaza din
// Administrare.

export const OWNERSHIP_OWN = 'proprie'
export const OWNERSHIP_EXTERNAL = 'externa'
export const DEFAULT_OWNERSHIP = OWNERSHIP_EXTERNAL

export const OWNERSHIP_OPTIONS = [
  { value: OWNERSHIP_EXTERNAL, label: 'Externa' },
  { value: OWNERSHIP_OWN, label: 'Proprie' },
]

// valoare din baza -> eticheta afisata ("Proprie" / "Externa"). Orice altceva
// (null, gol) se afiseaza ca valoarea implicita, "Externa".
export function ownershipLabel(value) {
  return value === OWNERSHIP_OWN ? 'Proprie' : 'Externa'
}

// text scris de un user sau citit dintr-un Excel -> valoarea din baza.
//   'proprie' | 'externa' pentru un text recunoscut ("Proprii", "externalizata"...)
//   ''        pentru text gol
//   null      pentru un text nerecunoscut (apelantul raporteaza eroare)
export function parseOwnership(raw) {
  const v = String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
  if (v === '') return ''
  if (['proprie', 'proprii', 'proprietate', 'own', 'owned'].includes(v)) return OWNERSHIP_OWN
  if (['externa', 'externe', 'extern', 'externi', 'externalizata', 'externalizate', 'external'].includes(v)) return OWNERSHIP_EXTERNAL
  return null
}

// pentru comutatorul din grila Excel-like (tasta Space): Proprie <-> Externa
export function toggleOwnershipLabel(label) {
  return parseOwnership(label) === OWNERSHIP_OWN ? ownershipLabel(OWNERSHIP_EXTERNAL) : ownershipLabel(OWNERSHIP_OWN)
}
