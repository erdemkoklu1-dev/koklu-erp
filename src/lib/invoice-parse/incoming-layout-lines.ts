import type { KalemItem, TextLine } from '../parsePdfBuffer'

type Cell = { str: string; x: number }
const SUMMARY = /(?:Mal\s*\/?\s*Hizmet\s+Toplam|Ara\s+Toplam|Toplam\s+Vergi|Vergiler\s+Dahil|Ödenecek\s+Tutar)/iu
const HEADER = /(?:Ürün\s+(?:Açıklaması|Adı)|Hizmet\s*\/\s*Ürün\s+Adı|Mal\s+Hizmet|Malzeme\s*\/\s*Hizmet|Açıklama)/iu
const UNIT = /^(AD|ADET|KWH|KG|KGM|LT|LİTRE|M|MT|M2|M3|PAKET|KUTU|HİZMET|SAAT)$/iu
const fold = (value: string) => value.toLocaleUpperCase('tr-TR').normalize('NFD').replace(/[\u0300-\u036f]/g, '')

/**
 * Türkçe para biçimini sayıya çevirir.
 *
 * ── BİNLİK AYIRICI ──────────────────────────────────────────────────────────
 * `2.740TL` Türkçe yazımda **2.740**'tır, 2,74 değil. Eski sürüm tek noktayı
 * her zaman ondalık ayırıcı sayıyordu; araç muayene faturasında satır tutarı
 * ₺2.740 yerine ₺2,74 okunuyor, satır toplamı ₺3.399,55 yerine ₺662,29 çıkıyordu.
 *
 * Kural **yalnız para hücrelerinde** geçerlidir: noktadan sonraki her blok tam
 * üç haneliyse nokta binlik ayırıcıdır — `2.740TL`, `1.138.500`. Aksi hâlde
 * ondalık ayırıcıdır: `59.50`, `270.36`.
 *
 * MİKTAR hücresinde aynı kural UYGULANAMAZ: A101 e-arşivinde adet sütunu
 * `1.000` / `0.500` biçiminde üç ondalıkla yazılır; orada nokta ondalık
 * ayırıcıdır. Bu yüzden iki ayrı fonksiyon var — tek bir "akıllı" tahmin
 * ikisinden birini mutlaka bozuyor.
 */
function number(value: string): number | null {
  let raw = value.replace(/\s|TL|TRY|₺/giu, '').replace(/[^\d.,-]/g, '')
  if (!raw) return null
  const comma = raw.lastIndexOf(','); const dot = raw.lastIndexOf('.')
  if (comma >= 0 && dot >= 0) {
    raw = comma > dot ? raw.replace(/\./g, '').replace(',', '.') : raw.replace(/,/g, '')
  } else if (comma >= 0) {
    raw = raw.replace(/\./g, '').replace(',', '.')
  } else if ((raw.match(/\./g) ?? []).length > 1) {
    const parts = raw.split('.')
    raw = `${parts.slice(0, -1).join('')}.${parts.at(-1)}`
  }
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : null
}

/** Para hücresi: tek nokta + tam üç hane ⇒ binlik ayırıcı (`2.740` = 2740). */
function money(value: string): number | null {
  const raw = value.replace(/\s|TL|TRY|₺/giu, '').replace(/[^\d.,-]/g, '')
  if (!raw) return null
  if (!raw.includes(',') && /^\d{1,3}(?:\.\d{3})+$/.test(raw)) {
    const parsed = Number(raw.replace(/\./g, ''))
    return Number.isFinite(parsed) ? parsed : null
  }
  return number(value)
}

function item(description: string, quantity: number, unit: string, unitPrice: number, lineTotal: number): KalemItem {
  return { urun_adi: description.replace(/\s+/g, ' ').trim(), miktar: quantity, birim: unit, birim_fiyat: unitPrice,
    iskonto_orani: 0, iskonto_tutari: 0, kdv_orani: 0, kdv_tutari: 0, satir_toplam: lineTotal }
}

/** `Sıra No` (1-3 hane) hücresi. */
const SEQUENCE = /^\d{1,3}$/
/**
 * Ürün/malzeme kodu.
 *
 * Saf rakam (`11550470`), noktalı kod (`00.02`, `Y.800.001`) veya harf-rakam
 * karışımı (`CT-2674`) olabilir. En az bir rakam ZORUNLUDUR; böylece ürün
 * adının ilk kelimesi (`SÜTAŞ`) yanlışlıkla kod sayılmaz.
 */
const PRODUCT_CODE = /^(?=[^\d]*\d)[A-Z0-9][A-Z0-9._/-]{1,24}$/iu
/** Barkod: GTIN/EAN — 8 hane ve üstü saf rakam. */
const BARCODE = /^\d{8,}$/

/**
 * Satırın kimlik hücrelerini (sıra no / ürün kodu / barkod) ayırıp açıklamanın
 * başladığı indeksi ve ürün kodunu döndürür.
 *
 * ── NEDEN GEREKLİ ───────────────────────────────────────────────────────────
 * Eskiden satırın `Sıra No` ile başlaması ZORUNLUYDU (`cells[0]` 1-3 hane).
 * Perakende şablonları (Migros e-arşiv) sıra no taşımaz; satır doğrudan **ürün
 * kodu** ile başlar: `11550470 | 08690767160189 | SÜTAŞ … | 1 | Adet | 59,50 TRY`.
 * Bu satırlar koordinat adapter'ına hiç girmiyor, metin tabanlı yedek extractor
 * devralıyordu. O extractor ürün kodunu ve barkodu ürün ADINA yapıştırıyor,
 * KDV oranını sabit %20 varsayıyor ve satır toplamını `birim fiyat × 1,20`
 * olarak UYDURUYORDU — faturada yazan tutar değil.
 */
function splitRowIdentity(cells: Cell[], quantityCell: number): { start: number; productCode: string | null } {
  let index = 0
  let productCode: string | null = null
  if (SEQUENCE.test(cells[index]?.str.trim() ?? '')) index += 1
  if (index < quantityCell && PRODUCT_CODE.test(cells[index]?.str.trim() ?? '')) {
    productCode = cells[index].str.trim()
    index += 1
    if (index < quantityCell && BARCODE.test(cells[index]?.str.trim() ?? '')) index += 1
  }
  return { start: index, productCode }
}

/**
 * KDV oranını **başlıkta ilan edilen sütundan** okur.
 *
 * ── NEDEN ───────────────────────────────────────────────────────────────────
 * Eskiden oran, satırın sonundan geriye doğru "100'den küçük, en fazla iki
 * haneli ilk sayı" aranarak bulunuyordu. `% | 20,00 | 28,33` biçiminde yazan
 * şablonda (yüzde işareti ayrı hücre) bu arama **KDV tutarını** oran sanıyordu:
 * gerçek oran %20 iken satıra `%28,33` yazılıyordu. Sütun kanıtı varken
 * tahmine gerek yok.
 */
function vatRateFromColumn(cells: Cell[], vatRateX: number | null): number | null {
  if (vatRateX === null) return null
  let best: { value: number; distance: number } | null = null
  for (const cell of cells) {
    const raw = cell.str.trim()
    if (raw === '%' || !/[\d]/.test(raw)) continue
    const value = number(raw.replace('%', ''))
    if (value === null || value < 0 || value > 100) continue
    const distance = Math.abs(cell.x - vatRateX)
    if (distance > 60) continue
    if (!best || distance < best.distance) best = { value, distance }
  }
  return best?.value ?? null
}

/**
 * Satır tutarı sütununun başlık kalıbı.
 *
 * `Mal Hizmet Tutarı`, `Malzeme / Hizmet Tutarı`, `Brüt Tutar`, `Tutarı`.
 * `İskonto Tutarı` ve `KDV Tutarı` BİLİNÇLİ olarak dışarıda: ikisi de "Tutar"
 * içerir ama satır neti değildir.
 */
const LINE_TOTAL_HEADER = /(?:MAL|MALZEME|HIZMET|BRUT)[^|]*TUTAR|^TUTAR/

/**
 * Satır tutarı sütununun x'i — adaylar arasından **EN SAĞDAKİ** seçilir.
 *
 * Perakende şablonunda başlık iki aşamalıdır:
 *   `… | 413:Brüt Tutar | 456:İskonto Tutar | 511:Brüt Tutar (İsk. Sonrası)`
 * Soldaki `Brüt Tutar` iskonto ÖNCESİ, sağdaki iskonto SONRASI tutardır. İlk
 * eşleşmeyi almak, iskontolu satırlarda (₺256,95 − ₺117,00 = ₺139,95) satır
 * netini iskonto öncesi değere sabitliyor ve fatura toplamını şişiriyordu.
 */
function widestLineTotalX(items: Cell[], current: number | null): number | null {
  let best = current
  for (const cell of items) {
    if (!LINE_TOTAL_HEADER.test(fold(cell.str))) continue
    if (best === null || cell.x > best) best = cell.x
  }
  return best
}

/** İlan edilmiş bir para sütununa en yakın tutar hücresini döndürür. */
function amountFromColumn(cells: Cell[], columnX: number | null): number | null {
  if (columnX === null) return null
  let best: { value: number; distance: number } | null = null
  for (const cell of cells) {
    const raw = cell.str.trim()
    if (raw.includes('%') || !/\d/.test(raw)) continue
    const value = money(raw)
    if (value === null) continue
    const distance = Math.abs(cell.x - columnX)
    if (distance > 70) continue
    if (!best || distance < best.distance) best = { value, distance }
  }
  return best?.value ?? null
}

function parseNumberedRow(
  cells: Cell[],
  quantityX: number | null,
  vatRateX: number | null,
  vatAmountX: number | null,
  lineTotalX: number | null,
): KalemItem | null {
  if (cells.length < 3) return null
  // ── Miktar hücresi: SÜTUN KANITI her şeyin önünde ──────────────────────
  // Başlıkta `Miktar` sütunu ilan edilmişse miktar YALNIZCA o sütundan okunur.
  //
  // Eskiden bu üç kural `findIndex` içinde EŞİT ağırlıktaydı ve ilk eşleşen
  // kazanıyordu. Açıklama sütunundaki `9,4M3` (azot tüpü hacmi) gömülü-birim
  // kalıbına uyduğu için MİKTAR sanılıyordu: gerçek miktar `1 Adet` iken satıra
  // 9,43 yazılıyor, satır toplamı da 9,43 × 500 = ₺4.715 olarak uyduruluyordu —
  // faturada yazan ₺500,00 yerine. Açıklamadaki kapasite/seri/tarih sayıları
  // sütun kanıtı taşımaz; gömülü-birim ve "sonraki hücre birimdir" sezgileri
  // ancak sütun İLAN EDİLMEMİŞSE devreye girer.
  const quantityCell = quantityX !== null
    ? cells.findIndex((cell, index) =>
        index > 0 && number(cell.str) !== null && Math.abs(cell.x - quantityX) <= 45)
    : cells.findIndex((cell, index) => {
        if (index <= 0 || number(cell.str) === null) return false
        if (/^\s*[\d.,]+\s*(?:AD|ADET|KWH|KG|KGM|LT|LİTRE|M|MT|M2|M3|PAKET|KUTU|HİZMET|SAAT)\s*$/iu.test(cell.str)) return true
        return UNIT.test(cells[index + 1]?.str.trim() ?? '')
      })
  if (quantityCell < 2) return null
  // Satır ya `Sıra No` ya da ürün kodu ile başlamalı; ikisi de yoksa bu bir
  // tablo satırı değildir (başlık altı serbest metin, dipnot vb.).
  const startsWithIdentity =
    SEQUENCE.test(cells[0]?.str.trim() ?? '') || PRODUCT_CODE.test(cells[0]?.str.trim() ?? '')
  if (!startsWithIdentity) return null
  const { start: descriptionStart, productCode } = splitRowIdentity(cells, quantityCell)
  const rawDescription = cells.slice(descriptionStart, quantityCell).map(cell => cell.str).join(' ').trim()
  if (/Kartlı\s+Ödeme\s+Hizmetine\s+Konu\s+Toplam/iu.test(rawDescription)) return null
  // Metin katmanında açıklama hücresi boş kalabilir (ürün adı görsel katmanda).
  // Böyle bir satırı ATMAK, tüm koordinat sonucunu metin tabanlı yedek
  // extractor'a kaptırıyordu; o da KDV'yi %20 varsayıp satır toplamını
  // uyduruyordu. Satır gerçek olduğu için ürün kodu ile temsil edilir ve
  // uyarı bırakılır: kullanıcı açıklamayı Düzenle ile tamamlar.
  const description = rawDescription || productCode || ''
  if (!description) return null
  const quantity = number(cells[quantityCell].str)
  if (quantity === null || quantity <= 0) return null
  const after = cells.slice(quantityCell + 1)
  const embeddedUnit = cells[quantityCell].str.match(/(?:AD|ADET|KWH|KG|KGM|LT|LİTRE|M|MT|M2|M3|PAKET|KUTU|HİZMET|SAAT)/iu)?.[0]
  const unitCell = after.find(cell => UNIT.test(cell.str.trim()))
  // Salt para birimi etiketi (`TL`, `T L`, `TRY`, `₺`) tutar DEĞİLDİR.
  // Eskiden bu hücreler listeye giriyor ve `monetary.at(-1)` çoğu şablonda
  // satır tutarı yerine `TL` metnine denk geliyordu; `explicitTotal` null olup
  // satır toplamı `miktar × birim fiyat` ile UYDURULUYORDU.
  const monetary = after.filter(cell => {
    const raw = cell.str.trim()
    if (raw.includes('%')) return false
    if (!/\d/.test(raw)) return false
    if (/^(?:T\s*L|TRY|TRL|₺)$/iu.test(raw)) return false
    return /(?:TL|TRY|₺)/iu.test(raw) || /[.,]/.test(raw)
  })
  const unitPrice = money(monetary[0]?.str ?? '') ?? 0
  // Satır tutarı önce İLAN EDİLEN sütundan; yoksa son para hücresinden; o da
  // yoksa hesaplanır. Hesaplama en son çaredir, çünkü faturada yazan tutar
  // iskonto sonrası olabilir.
  const explicitTotal = amountFromColumn(after, lineTotalX) ?? money(monetary.at(-1)?.str ?? '')
  const lineTotal = explicitTotal ?? Math.round(quantity * unitPrice * 100) / 100
  const result = item(description, quantity, embeddedUnit ?? unitCell?.str.trim() ?? 'Adet', unitPrice, lineTotal)
  // ── İskonto: SÜTUN KANITI ile ──────────────────────────────────────────
  // `Brüt Tutar | İskonto Tutar | İsk. Sonrası Brüt Tutar` taşıyan şablonlarda
  // satır toplamı iskonto SONRASI tutardır. İskonto okunmadığında
  // `miktar × birim fiyat = satır toplamı` invariant'ı ihlal görünüyor ve
  // doğru parse edilmiş satır `line_arithmetic_mismatch` ile bloklanıyordu.
  // Fark yalnızca gerçekten bir hücrede YAZIYORSA iskonto kabul edilir.
  const impliedDiscount = Math.round((quantity * unitPrice - lineTotal) * 100) / 100
  if (impliedDiscount > 0) {
    const evidence = monetary.some(cell => {
      const amount = money(cell.str)
      return amount !== null && Math.abs(amount - impliedDiscount) < 0.015
    })
    if (evidence) {
      result.iskonto_tutari = impliedDiscount
      result.iskonto_orani = unitPrice > 0
        ? Math.round((impliedDiscount / (quantity * unitPrice)) * 10000) / 100
        : 0
    }
  }
  result.urun_kodu = productCode
  if (!rawDescription) result.parse_warnings = ['açıklama metin katmanında bulunamadı']
  // Öncelik: ilan edilmiş KDV sütunu > satır içi `%20` yazımı > son çare tarama.
  const columnRate = vatRateFromColumn(after, vatRateX)
  const inlineRate = after.map(cell => cell.str.match(/%\s*([\d.,]+)/)?.[1]).find(Boolean)
  const trailingRate = [...after].reverse().find(cell => /^\d{1,2}(?:[.,]\d+)?$/.test(cell.str.trim()) && (number(cell.str) ?? 101) <= 100)
  result.kdv_orani = columnRate ?? (inlineRate ? number(inlineRate) ?? 0 : trailingRate ? number(trailingRate.str) ?? 0 : 0)
  // KDV tutarı da ilan edilen sütundan okunur; yoksa KDV HARİÇ varsayımıyla
  // hesaplanır ve faturanın özeti KDV dahil gösteriyorsa `applyTaxBasis` düzeltir.
  result.kdv_tutari = amountFromColumn(after, vatAmountX)
    ?? Math.round(result.satir_toplam * result.kdv_orani) / 100
  return result
}

/** Satıcıya değil kolon başlığı ve hücre tiplerine bağlı koordinat adapter'ı. */
export function parseIncomingLayoutLines(lines: TextLine[]): KalemItem[] {
  const items: KalemItem[] = []; let inTable = false; let unnumbered = false; let pendingDescription = ''; let quantityX: number | null = null
  let vatRateX: number | null = null
  let vatAmountX: number | null = null
  let lineTotalX: number | null = null
  for (const line of lines) {
    const folded = fold(line.text)
    if (!inTable && (HEADER.test(line.text) || /URUN ACIKLAMASI|HIZMET \/ URUN ADI|MAL HIZMET|ACIKLAMA/.test(folded)) && /MIKTAR|ADET|BIRIM FIYAT|FIYAT/.test(folded)) {
      inTable = true; unnumbered = /URUN ACIKLAMASI/.test(folded) && !/(?:SIRA|\bNO\b)/.test(folded)
      quantityX = line.items.find(cell => /MIKTAR|ADET/.test(fold(cell.str)))?.x ?? null
      vatRateX = line.items.find(cell => /KDV\s*ORANI/.test(fold(cell.str)))?.x ?? null
      vatAmountX = line.items.find(cell => /KDV\s*TUTAR/.test(fold(cell.str)))?.x ?? null
      lineTotalX = widestLineTotalX(line.items, null)
      continue
    }
    // Sütun başlıkları çok satırlı olabilir (`KDV` / `Oranı`, `İsk. Sonrası` /
    // `Brüt Tutar` ayrı satırlarda). İlk veri satırı gelene kadar tamamlanır.
    if (inTable && items.length === 0) {
      vatRateX ??= line.items.find(cell => /KDV\s*ORANI/.test(fold(cell.str)))?.x ?? null
      vatAmountX ??= line.items.find(cell => /KDV\s*TUTAR/.test(fold(cell.str)))?.x ?? null
      lineTotalX = widestLineTotalX(line.items, lineTotalX)
    }
    if (!inTable) continue
    if (SUMMARY.test(line.text)) break
    const cells = line.items.filter(cell => cell.str.trim()).sort((a, b) => a.x - b.x)
    if (unnumbered) {
      const qtyIndex = cells.findIndex(cell => cell.x >= 150 && cell.x < 215 && number(cell.str) !== null)
      if (qtyIndex >= 1 || (qtyIndex === 0 && pendingDescription)) {
        const description = `${pendingDescription} ${cells.slice(0, qtyIndex).map(cell => cell.str).join(' ')}`.trim()
        const quantity = number(cells[qtyIndex].str); const unitPrice = money(cells[qtyIndex + 1]?.str ?? ''); const total = money(cells.at(-1)?.str ?? '')
        if (description && quantity !== null && unitPrice !== null && total !== null) { items.push(item(description, quantity, Number.isInteger(quantity) ? 'Adet' : 'KG', unitPrice, total)); pendingDescription = '' }
      } else if (cells.length === 1 && cells[0].x < 150) pendingDescription = `${pendingDescription} ${cells[0].str}`.trim()
      continue
    }
    const parsed = parseNumberedRow(cells, quantityX, vatRateX, vatAmountX, lineTotalX)
    if (parsed) items.push(parsed)
  }
  return items
}
