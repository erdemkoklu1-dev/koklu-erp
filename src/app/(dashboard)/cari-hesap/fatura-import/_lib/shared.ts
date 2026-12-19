/**
 * `fatura-import` sayfasının ortak yardımcıları.
 *
 * Faz 2'de 3105 satırlık tek dosyadan çıkarıldı; **davranış değişmedi**.
 * Kullanıcısı kalmayan `amountsClose`, `namesStronglySimilar` ve `findByName`
 * bu taşıma sırasında silindi (grep kanıtı: yalnız tanım satırları vardı).
 */
import { formatCurrency } from '@/lib/finance/formatters'

export function normalizeName(name: string): string {
  return name
    .toLocaleLowerCase('tr-TR')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[ıİ]/g, 'i')
    .replace(/[şŞ]/g, 's')
    .replace(/[ğĞ]/g, 'g')
    .replace(/[üÜ]/g, 'u')
    .replace(/[öÖ]/g, 'o')
    .replace(/[çÇ]/g, 'c')
    .replace(/\b(limited|ltd|sti|stı|sirketi|anonim|as|a s|sanayi|san|ticaret|tic|pazarlama|paz|ithalat|ihracat|insaat|ins|ve|co|corp)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function normalizeLooseName(name: string): string {
  return normalizeName(name).replace(/\b\w\b/g, '').replace(/\s+/g, ' ').trim()
}

export function normNo(s: string | null | undefined): string {
  return (s ?? '').replace(/\s/g, '').toUpperCase()
}

export function normalizeInvoiceNo(value: string | null | undefined): string {
  return (value ?? '').toLocaleUpperCase('tr-TR').replace(/[^A-Z0-9]/g, '')
}

export function normVkn(v: string | null | undefined): string {
  return (v ?? '').replace(/\D/g, '')
}

export function namesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeName(a ?? '')
  const nb = normalizeName(b ?? '')
  if (!na || !nb) return false
  if (na === nb) return true
  const la = normalizeLooseName(na)
  const lb = normalizeLooseName(nb)
  if (!la || !lb) return false
  if (la === lb) return true
  return la.length >= 8 && lb.length >= 8 && (la.includes(lb) || lb.includes(la))
}

export type Sube = { id: string; ad: string }


/** Tutarı TL biçiminde gösterir; null ise tire. */
export function fmtAmt(v: number | null | undefined): string {
  if (v === null || v === undefined) return '—'
  return formatCurrency(v)
}
