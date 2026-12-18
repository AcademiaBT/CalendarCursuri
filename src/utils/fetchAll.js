// Citeste TOATE randurile unei interogari Supabase, pagina cu pagina.
//
// De ce: serverul intoarce implicit cel mult 1000 de randuri per cerere,
// fara nicio eroare - un backup facut dintr-un singur select ar fi taiat
// tacut dupa primele 1000 de cursuri, pe masura ce istoricul creste.
//
// buildQuery: functie care intoarce o interogare NOUA la fiecare apel, ex:
//   () => supabase.from('courses').select('*').order('start_date').order('id')
// (ordinea trebuie sa fie stabila - de aceea se sorteaza si dupa "id").
export async function fetchAllRows(buildQuery, pageSize = 1000) {
  const all = []
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1)
    if (error) return { data: null, error }
    all.push(...(data || []))
    if (!data || data.length < pageSize) break
  }
  return { data: all, error: null }
}
