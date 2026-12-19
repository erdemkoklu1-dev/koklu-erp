/**
 * Satır tutarının KDV **dahil** mi **hariç** mi olduğunu faturanın kendi
 * özetinden çıkarır ve satır KDV'lerini buna göre hesaplar.
 *
 * ── NEDEN GEREKLİ ───────────────────────────────────────────────────────────
 * Türk e-fatura şablonlarında satır tutarı sütunu iki farklı anlam taşıyor:
 *
 *   • TSE / kurumsal şablon — "Mal Hizmet Tutarı" = KDV **hariç** net.
 *       1 AD × 270,36 = 270,36 ; KDV %20 = 54,07 ; ödenecek 324,43
 *
 *   • Perakende e-arşiv (Migros, A101) — "Brüt Tutar" = KDV **dahil**.
 *       1 Adet × 59,50 = 59,50 ; ARA TOPLAM = FATURA TOPLAMI = 536,64
 *       ve TOPLAM KDV 11,74 bu 536,64'ün İÇİNDEDİR.
 *
 * Parser eskiden her satır için `kdv_tutari = satır tutarı × oran / 100`
 * hesaplıyordu. Perakende şablonda bu, KDV'yi matrahın değil KDV dahil tutarın
 * üzerinden hesaplamak demekti: 9 kalemlik bir Migros faturasında satır KDV'leri
 * toplamı ₺13,17 çıkıyor, faturada yazan ise ₺11,74 idi.
 *
 * Buradaki kural **faturanın kendi özetine** dayanır, satıcı adına değil:
 * satır tutarları toplamı ödenecek tutara eşitse ve ayrıca pozitif bir KDV
 * toplamı yazıyorsa, satır tutarları KDV dahildir.
 *
 * Modül saftır (bağımlılıksız), `node --test` altında doğrudan test edilir.
 */

export interface TaxBasisLine {
  kdv_orani?: number | null
  kdv_tutari?: number | null
  satir_toplam?: number | null
}

export interface TaxBasisHeader {
  /** Faturada yazan toplam KDV. */
  vatTotal?: number | null
  /** Ödenecek / vergiler dahil toplam. */
  payableTotal?: number | null
}

export type TaxBasis = 'kdv_dahil' | 'kdv_haric' | 'belirsiz'

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function sumLineTotals(lines: TaxBasisLine[]): number {
  return round2(lines.reduce((sum, line) => sum + (Number(line.satir_toplam) || 0), 0))
}

/**
 * Satır tutarlarının KDV dahil olup olmadığını belirler.
 *
 * `belirsiz` döndüğünde çağıran taraf **hiçbir şeyi değiştirmemelidir** —
 * tahmin etmektense dokunmamak doğrudur.
 */
export function detectTaxBasis(lines: TaxBasisLine[], header: TaxBasisHeader): TaxBasis {
  const lineSum = sumLineTotals(lines)
  const payable = Number(header.payableTotal)
  const vat = Number(header.vatTotal)
  if (lines.length === 0 || !Number.isFinite(payable) || payable <= 0 || lineSum <= 0) return 'belirsiz'
  // Kuruş toleransı: satır başına 1 kuruş yuvarlama payı.
  const tolerance = Math.max(0.02, 0.01 * lines.length)

  // Satır toplamı = ödenecek ⇒ KDV satırların İÇİNDE (pozitif KDV varsa).
  if (Math.abs(lineSum - payable) <= tolerance) {
    return Number.isFinite(vat) && vat > 0.005 ? 'kdv_dahil' : 'belirsiz'
  }
  // Satır toplamı + KDV = ödenecek ⇒ satırlar KDV HARİÇ.
  if (Number.isFinite(vat) && Math.abs(lineSum + vat - payable) <= tolerance) {
    return 'kdv_haric'
  }
  return 'belirsiz'
}

/**
 * Satır KDV tutarlarını belirlenen matrah temeline göre yeniden hesaplar.
 *
 * Girdi mutasyona uğratılmaz; yeni dizi döner. `belirsiz` temelde dizi aynen
 * döner — uydurma yapılmaz.
 */
export function applyTaxBasis<T extends TaxBasisLine>(lines: T[], basis: TaxBasis): T[] {
  if (basis === 'belirsiz') return lines
  return lines.map(line => {
    const rate = Number(line.kdv_orani) || 0
    const total = Number(line.satir_toplam) || 0
    if (rate <= 0 || total === 0) return line
    const vat = basis === 'kdv_dahil'
      ? total * rate / (100 + rate)
      : total * rate / 100
    return { ...line, kdv_tutari: round2(vat) }
  })
}

/**
 * Faturada **toplam KDV satırı yoksa** satır KDV sütunundan türetir.
 *
 * Yalnızca türetilen değer belgenin kendi özetiyle uzlaşıyorsa döner:
 * `Σ satır KDV ≈ vergiler dahil toplam − mal/hizmet toplamı`. Uzlaşmıyorsa
 * `null` döner ve alan boş kalır — tahmin edilmez.
 *
 * TSE SOJUZTEST faturasında toplam KDV satırı yok ama her satırda KDV sütunu
 * var: 307 + 486 + 115 + 500 = 1.408 ve 8.448 − 7.040 = 1.408 ⇒ uzlaşır.
 * ARAS elektrik faturasında satır KDV sütunu yok (Σ = 0) ve fark ₺214,51
 * (KDV + diğer vergiler) ⇒ uzlaşmaz, alan boş bırakılır.
 */
export function reconcileVatTotal(
  lines: TaxBasisLine[],
  subtotal: number | null | undefined,
  taxInclusiveTotal: number | null | undefined,
): number | null {
  if (lines.length === 0) return null
  const base = Number(subtotal)
  const gross = Number(taxInclusiveTotal)
  if (!Number.isFinite(base) || !Number.isFinite(gross)) return null
  const lineVat = round2(lines.reduce((sum, line) => sum + (Number(line.kdv_tutari) || 0), 0))
  if (lineVat <= 0.005) return null
  const expected = round2(gross - base)
  const tolerance = Math.max(0.02, 0.01 * lines.length)
  return Math.abs(lineVat - expected) <= tolerance ? lineVat : null
}

/**
 * Satırlardan matrahı (KDV hariç ara toplam) türetir.
 *
 * `kdv_dahil` temelde satır tutarından KDV düşülür; `kdv_haric` temelde satır
 * tutarları zaten matrahtır. `belirsiz` ise `null` döner — tahmin edilmez.
 */
export function deriveSubtotal(lines: TaxBasisLine[], basis: TaxBasis): number | null {
  if (basis === 'belirsiz' || lines.length === 0) return null
  const total = lines.reduce((sum, line) => {
    const amount = Number(line.satir_toplam) || 0
    if (basis === 'kdv_haric') return sum + amount
    const rate = Number(line.kdv_orani) || 0
    return sum + (rate > 0 ? amount * 100 / (100 + rate) : amount)
  }, 0)
  return round2(total)
}
