/**
 * Fatura import tanılama logu.
 *
 * Önizleme ekranı her satır için `[row-state]`, `[incoming supplier match]` ve
 * `[incoming duplicate check]` blokları basıyordu. Bu bloklar tedarikçi unvanı ve
 * VKN gibi kişisel/ticari verileri **production tarayıcı konsoluna** döküyordu ve
 * 50 faturalık bir ZIP'te konsolu kullanılamaz hâle getiriyordu.
 *
 * Artık loglar `NEXT_PUBLIC_DEBUG_IMPORT=1` bayrağının arkasında. Bayrak kapalıyken
 * hiçbir şey yazılmaz; açıkken bile kimlik alanları maskelenir.
 */

export const IMPORT_DEBUG_ENABLED =
  typeof process !== 'undefined' && process.env?.NEXT_PUBLIC_DEBUG_IMPORT === '1'

/** VKN/TCKN gibi kimlik numaralarını `58******64` biçiminde maskeler. */
export function maskTaxNo(value: string | number | null | undefined): string | null {
  const digitsOnly = String(value ?? '').replace(/\D/g, '')
  if (!digitsOnly) return null
  if (digitsOnly.length <= 4) return '*'.repeat(digitsOnly.length)
  return `${digitsOnly.slice(0, 2)}${'*'.repeat(digitsOnly.length - 4)}${digitsOnly.slice(-2)}`
}

/** Unvanı ilk kelime + uzunluk olarak kısaltır; tam unvan loga düşmez. */
export function maskName(value: string | null | undefined): string | null {
  const name = String(value ?? '').trim()
  if (!name) return null
  const first = name.split(/\s+/)[0]
  return `${first}… (${name.length} karakter)`
}

export function debugImport(label: string, payload: Record<string, unknown>): void {
  if (!IMPORT_DEBUG_ENABLED) return
  console.log(label, payload)
}
