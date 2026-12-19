/**
 * Parse sonucunun **alan bazlı semantik denetimi**.
 *
 * ── NEDEN ───────────────────────────────────────────────────────────────────
 * Kalem ADEDİ ve genel toplam doğru olsa bile kalem ALANLARI yanlış olabilir.
 * TSE faturasında seri numarasının (`TS02026000120563`) miktara dönüşmesi tam
 * olarak böyle kaçmıştı: 1 kalem sayıldı, toplam ₺324,43 tuttu, ama miktar
 * 2.026.000.120.563 yazıyordu. Bu modül `items.length === n` türü zayıf
 * assertion'ların yerine geçer.
 *
 * Modül saftır: PDF okumaz, dosya sistemine dokunmaz, yalnız bir `ParseResult`
 * benzeri nesneyi denetler. Böylece `node --test` altında sentetik girdiyle de,
 * private corpus script'lerinden gerçek faturayla da çalışır.
 *
 * ── HASSAS VERİ ─────────────────────────────────────────────────────────────
 * Bulgular yalnız alan ADI ve sayısal/boole kanıt taşır; unvan ve VKN
 * çağıran tarafından maskelenir.
 */

/** Köklü Yangın'ın VKN'si. Gelen faturada ALICI, giden faturada SATICIdır. */
export const KOKLU_VKN = '5830028164'

/** Türkiye'de yürürlükte olan / geçmişte kullanılmış KDV oranları. */
export const VALID_VAT_RATES = new Set([0, 1, 8, 10, 18, 20])

export interface AuditLine {
  urun_kodu?: string | null
  urun_adi?: string | null
  miktar?: number | null
  birim?: string | null
  birim_fiyat?: number | null
  iskonto_tutari?: number | null
  kdv_orani?: number | null
  kdv_tutari?: number | null
  satir_toplam?: number | null
}

export interface AuditInvoice {
  fatura_no?: string | null
  fatura_tarihi?: string | null
  musteri_vkn?: string | null
  musteri_adi?: string | null
  satici_vkn?: string | null
  satici_adi?: string | null
  mal_hizmet_toplami?: number | null
  kdv_tutari?: number | null
  odenecek_tutar?: number | null
  kalemler?: AuditLine[] | null
}

export interface Mismatch {
  invoice: string
  field: string
  expected: string
  actual: string
}

export interface AuditOptions {
  direction: 'gelen' | 'giden'
  /** Dosya adından çıkarılan fatura numarası — bağımsız kanıt. */
  expectedInvoiceNo?: string | null
  /** Dosya adından çıkarılan karşı taraf VKN'si — bağımsız kanıt. */
  expectedCounterpartyTaxNo?: string | null
  /** Rapor satırında görünecek kimlik (varsayılan: fatura no). */
  label?: string
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function text(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function close(a: unknown, b: unknown, tolerance = 0.015): boolean {
  const x = Number(a)
  const y = Number(b)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false
  return Math.abs(x - y) <= tolerance
}

/**
 * Açıklamadaki uzun sayı dizileri (seri no) ve tarihler.
 * Bu değerlerin hiçbiri miktar veya birim fiyat OLAMAZ.
 */
export function forbiddenQuantityTokens(description: string): number[] {
  const tokens: number[] = []
  // Kelime sınırı KULLANILMAZ: `TS02026000120563` gibi harf önekli seri
  // numaralarında rakam dizisi harfle bitişiktir ve `\b` eşleşmeyi engeller.
  for (const match of description.matchAll(/\d{6,}/g)) {
    const value = Number(match[0])
    if (Number.isFinite(value)) tokens.push(value)
  }
  for (const match of description.matchAll(/\b(\d{1,2})[.](\d{1,2})[.](\d{4})\b/g)) {
    const value = Number(`${match[1]}${match[2].padStart(2, '0')}${match[3]}`)
    if (Number.isFinite(value)) tokens.push(value)
  }
  return tokens
}

/**
 * Tek bir faturanın alan bazlı denetimi.
 *
 * Döndürülen liste boşsa fatura semantik invariant'ların tamamını geçmiştir.
 */
export function auditParsedInvoice(parsed: AuditInvoice, options: AuditOptions): Mismatch[] {
  const problems: Mismatch[] = []
  const invoice = options.label ?? text(parsed.fatura_no) ?? '<isimsiz>'
  const add = (field: string, expected: unknown, actual: unknown) =>
    problems.push({ invoice, field, expected: String(expected), actual: String(actual) })
  const items = parsed.kalemler ?? []

  // ── Taraf yönü ───────────────────────────────────────────────────────────
  // Köklü'nün hangi tarafta durduğu YÖNE göre sabittir ve değişemez.
  if (options.direction === 'gelen') {
    if (text(parsed.musteri_vkn) !== KOKLU_VKN) add('alici_vkn', KOKLU_VKN, text(parsed.musteri_vkn) || '<boş>')
    if (text(parsed.satici_vkn) === KOKLU_VKN) add('satici_vkn', `≠ ${KOKLU_VKN}`, 'kendi VKN\'miz satıcı olarak okundu')
    if (text(parsed.satici_adi).length < 3) add('satici_adi', 'dolu', '<boş>')
  } else {
    if (text(parsed.musteri_vkn) === KOKLU_VKN) add('musteri_vkn', `≠ ${KOKLU_VKN}`, 'kendi VKN\'miz müşteri olarak okundu')
    if (text(parsed.musteri_adi).length < 3) add('musteri_adi', 'dolu', '<boş>')
  }

  const counterpartyTaxNo = options.direction === 'gelen' ? text(parsed.satici_vkn) : text(parsed.musteri_vkn)
  if (options.expectedCounterpartyTaxNo && counterpartyTaxNo !== options.expectedCounterpartyTaxNo) {
    add(options.direction === 'gelen' ? 'satici_vkn' : 'musteri_vkn', 'dosya adıyla aynı', 'farklı')
  }
  if (counterpartyTaxNo && counterpartyTaxNo.length !== 10 && counterpartyTaxNo.length !== 11) {
    add('vergi_kimligi', 'VKN 10 / TCKN 11 hane', `${counterpartyTaxNo.length} hane`)
  }

  // ── Başlık alanları ──────────────────────────────────────────────────────
  if (options.expectedInvoiceNo && text(parsed.fatura_no) !== options.expectedInvoiceNo) {
    add('fatura_no', options.expectedInvoiceNo, text(parsed.fatura_no) || '<boş>')
  }
  if (!text(parsed.fatura_no)) add('fatura_no', 'dolu', '<boş>')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text(parsed.fatura_tarihi))) {
    add('fatura_tarihi', 'YYYY-MM-DD', text(parsed.fatura_tarihi) || '<boş>')
  }
  if (!(Number(parsed.odenecek_tutar) > 0)) add('odenecek_tutar', '> 0', text(parsed.odenecek_tutar) || '<boş>')
  if (items.length === 0) add('kalemler', '≥ 1', '0')

  // ── Satır bazlı semantik ────────────────────────────────────────────────
  items.forEach((item, index) => {
    const line = `kalem[${index + 1}]`
    const description = text(item.urun_adi)
    if (!description) add(`${line}.urun_adi`, 'dolu', '<boş>')
    if (!(Number(item.miktar) > 0)) add(`${line}.miktar`, '> 0', text(item.miktar) || '<boş>')
    if (!text(item.birim)) add(`${line}.birim`, 'dolu', '<boş>')
    if (!(Number(item.birim_fiyat) > 0)) add(`${line}.birim_fiyat`, '> 0', text(item.birim_fiyat) || '<boş>')

    const rate = Number(item.kdv_orani) || 0
    if (!VALID_VAT_RATES.has(rate)) add(`${line}.kdv_orani`, [...VALID_VAT_RATES].join('/'), String(rate))

    // miktar × birim fiyat − iskonto ≈ satır net
    const expectedNet = round2(Number(item.miktar) * Number(item.birim_fiyat) - (Number(item.iskonto_tutari) || 0))
    const net = Number(item.satir_toplam)
    const tolerance = Math.max(0.05, 0.005 * Math.max(Math.abs(expectedNet), Math.abs(net)))
    if (Number.isFinite(net) && Math.abs(expectedNet - net) > tolerance) {
      add(`${line}.satir_toplam`, expectedNet.toFixed(2), net.toFixed(2))
    }

    // Seri no / açıklama tarihi miktar veya fiyat OLAMAZ.
    for (const forbidden of forbiddenQuantityTokens(description)) {
      if (close(item.miktar, forbidden, 0.0001)) {
        add(`${line}.miktar`, 'açıklamadaki sayı değil', 'seri no/tarih miktara dönüştü')
      }
      if (close(item.birim_fiyat, forbidden, 0.0001)) {
        add(`${line}.birim_fiyat`, 'açıklamadaki sayı değil', 'seri no/tarih fiyata dönüştü')
      }
    }
  })

  // ── Fatura özeti ────────────────────────────────────────────────────────
  const lineSum = round2(items.reduce((sum, item) => sum + (Number(item.satir_toplam) || 0), 0))
  const payable = Number(parsed.odenecek_tutar)
  const vat = Number(parsed.kdv_tutari)
  const subtotal = Number(parsed.mal_hizmet_toplami)
  const summaryTolerance = Math.max(0.05, 0.01 * items.length)

  if (Number.isFinite(subtotal) && items.length > 0 && Math.abs(lineSum - subtotal) > summaryTolerance) {
    add('mal_hizmet_toplami', `Σ satır net = ${lineSum.toFixed(2)}`, subtotal.toFixed(2))
  }
  if (Number.isFinite(payable) && items.length > 0) {
    const inclusive = Math.abs(lineSum - payable) <= summaryTolerance
    const exclusive = Number.isFinite(vat) && Math.abs(lineSum + vat - payable) <= summaryTolerance
    // Tevkifat, TRT payı, enerji fonu gibi ek vergiler ikisini de bozabilir;
    // o hâlde ödenecek tutar en azından satır toplamının ALTINA düşemez.
    if (!inclusive && !exclusive && payable < lineSum - summaryTolerance) {
      add('odenecek_tutar', `≥ Σ satır net (${lineSum.toFixed(2)})`, payable.toFixed(2))
    }
  }
  if (Number.isFinite(vat) && vat > 0.005 && items.length > 0) {
    const lineVat = round2(items.reduce((sum, item) => sum + (Number(item.kdv_tutari) || 0), 0))
    if (lineVat > 0.005 && Math.abs(lineVat - vat) > summaryTolerance) {
      add('kdv_tutari', `Σ satır KDV = ${lineVat.toFixed(2)}`, vat.toFixed(2))
    }
    // `%0 KDV` + pozitif KDV toplamı ÇELİŞKİDİR — TSE faturasındaki hata sınıfı:
    // ekranda %0 yazarken fatura KDV'si ₺54,07 ve toplam ₺324,43 görünüyordu.
    if (!items.some(item => (Number(item.kdv_orani) || 0) > 0)) {
      add('kalem.kdv_orani', `KDV ${vat.toFixed(2)} için > 0`, 'tüm kalemlerde %0')
    }
  }

  return problems
}

/** Sabit oracle tablosuyla birebir alan karşılaştırması. */
export interface LineOracle {
  urun_kodu?: string | null
  urun_adi: string
  miktar: number
  birim: string
  birim_fiyat: number
  iskonto_tutari?: number
  kdv_orani: number
  kdv_tutari: number
  satir_toplam: number
}

export interface InvoiceOracle {
  fatura_no: string
  fatura_tarihi: string
  satici_vkn?: string
  alici_vkn?: string
  musteri_vkn?: string
  mal_hizmet_toplami: number
  kdv_tutari: number
  odenecek_tutar: number
  kalemler: LineOracle[]
}

export function auditAgainstOracle(parsed: AuditInvoice, oracle: InvoiceOracle): Mismatch[] {
  const problems: Mismatch[] = []
  const invoice = oracle.fatura_no
  const add = (field: string, expected: unknown, actual: unknown) =>
    problems.push({ invoice, field, expected: String(expected), actual: String(actual) })
  const items = parsed.kalemler ?? []

  if (text(parsed.fatura_no) !== oracle.fatura_no) add('fatura_no', oracle.fatura_no, text(parsed.fatura_no) || '<boş>')
  if (text(parsed.fatura_tarihi) !== oracle.fatura_tarihi) add('fatura_tarihi', oracle.fatura_tarihi, text(parsed.fatura_tarihi) || '<boş>')
  if (oracle.satici_vkn && text(parsed.satici_vkn) !== oracle.satici_vkn) add('satici_vkn', 'oracle ile aynı', 'farklı')
  if (oracle.alici_vkn && text(parsed.musteri_vkn) !== oracle.alici_vkn) add('alici_vkn', 'oracle ile aynı', 'farklı')
  if (oracle.musteri_vkn && text(parsed.musteri_vkn) !== oracle.musteri_vkn) add('musteri_vkn', 'oracle ile aynı', 'farklı')
  if (!close(parsed.mal_hizmet_toplami, oracle.mal_hizmet_toplami)) add('mal_hizmet_toplami', oracle.mal_hizmet_toplami, text(parsed.mal_hizmet_toplami) || '<boş>')
  if (!close(parsed.kdv_tutari, oracle.kdv_tutari)) add('kdv_tutari', oracle.kdv_tutari, text(parsed.kdv_tutari) || '<boş>')
  if (!close(parsed.odenecek_tutar, oracle.odenecek_tutar)) add('odenecek_tutar', oracle.odenecek_tutar, text(parsed.odenecek_tutar) || '<boş>')

  if (items.length !== oracle.kalemler.length) {
    add('kalem_sayisi', oracle.kalemler.length, items.length)
    return problems
  }

  oracle.kalemler.forEach((expected, index) => {
    const actual = items[index]
    const line = `kalem[${index + 1}]`
    if (text(actual.urun_kodu) !== text(expected.urun_kodu)) {
      add(`${line}.urun_kodu`, expected.urun_kodu ?? '<boş>', text(actual.urun_kodu) || '<boş>')
    }
    if (text(actual.urun_adi) !== text(expected.urun_adi)) {
      add(`${line}.urun_adi`, expected.urun_adi, text(actual.urun_adi) || '<boş>')
    }
    if (!close(actual.miktar, expected.miktar, 0.0001)) add(`${line}.miktar`, expected.miktar, text(actual.miktar))
    // Birim canonical karşılığıyla kabul edilir (AD ⇄ Adet).
    const expectedUnit = text(expected.birim).toLocaleUpperCase('tr-TR')
    const actualUnit = text(actual.birim).toLocaleUpperCase('tr-TR')
    if (!actualUnit.startsWith(expectedUnit.slice(0, 2))) add(`${line}.birim`, expected.birim, actual.birim || '<boş>')
    if (!close(actual.birim_fiyat, expected.birim_fiyat)) add(`${line}.birim_fiyat`, expected.birim_fiyat, text(actual.birim_fiyat))
    if (!close(actual.iskonto_tutari ?? 0, expected.iskonto_tutari ?? 0)) add(`${line}.iskonto_tutari`, expected.iskonto_tutari ?? 0, text(actual.iskonto_tutari ?? 0))
    if (!close(actual.kdv_orani, expected.kdv_orani, 0.0001)) add(`${line}.kdv_orani`, expected.kdv_orani, text(actual.kdv_orani))
    if (!close(actual.kdv_tutari, expected.kdv_tutari)) add(`${line}.kdv_tutari`, expected.kdv_tutari, text(actual.kdv_tutari))
    if (!close(actual.satir_toplam, expected.satir_toplam)) add(`${line}.satir_toplam`, expected.satir_toplam, text(actual.satir_toplam))
  })

  return problems
}
