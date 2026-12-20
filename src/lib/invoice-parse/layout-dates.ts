/**
 * Etiketli tarih alanlarını **koordinatlardan** bulur.
 *
 * ── NEDEN GEREKLİ ───────────────────────────────────────────────────────────
 * Tarih, metin katmanında etiketin hemen ardından gelmeyebilir. SEMİHLER
 * faturasında yerleşim şöyle:
 *
 *     y=657   25:Vergi Dairesi: | 82:İKİTELLİ VERGİ DAİRESİ | 484:04- | 499:12- | 515:2026
 *     y=648   25:VKN : | 51:7600070354 | 407:Fatura Tarihi: | 484:15:30:37
 *
 * Etiket `Fatura Tarihi:` y=648'de, DEĞERİ bir ÜST satırda (y=657) ve üç ayrı
 * hücreye bölünmüş; etiketin kendi satırında ise sadece SAAT var. Metni satır
 * satır birleştirip "etiketten sonraki 160 karakter" içinde tarih arayan eski
 * yöntem burada `15:30:37`yi görüp vazgeçiyor ve tarih `null` kalıyordu.
 * Sonuç: fatura `invoice_date_missing` ile `parse_hatasi` damgası yiyordu.
 *
 * Buradaki yöntem yerleşime bakar: etiket hücresinin x'ini bulur, komşu
 * satırlarda **etiketin sağında** kalan hücreleri birleştirip tarih arar.
 * Etiketin SOLUNDA kalan hücreler (başka bir sütunun değerleri) hiç
 * değerlendirilmez — yanlış sütundan tarih çalınmaz.
 *
 * Modül saftır: tarih çözücü dışarıdan verilir, böylece `parsePdfBuffer` ile
 * dairesel bağımlılık oluşmaz ve `node --test` altında doğrudan test edilir.
 */

export interface LayoutCell {
  x: number
  str: string
}

export interface LayoutLine {
  y: number
  text: string
  items: LayoutCell[]
}

/** Etiket satırının kaç satır yukarı/aşağısına bakılacağı. */
const LINE_RADIUS = 2

/** Değerin etiketin solunda başlamasına izin verilen pay (punto kayması). */
const LEFT_SLACK = 12

export interface LabelledDateHit {
  value: string
  /** Etiket satırına göre ofset: 0 aynı satır, -1 bir üst satır … */
  lineOffset: number
}

/**
 * Verilen etiketlerden ilkini taşıyan satırı bulur ve çevresindeki hücrelerden
 * tarihi çıkarır.
 *
 * Arama sırası: önce etiketin kendi satırı, sonra en yakın komşu satır.
 * `parseDate` `null` döndürdüğü sürece bir sonraki aday denenir.
 */
export function findLabelledDateFromLayout(
  lines: LayoutLine[],
  labels: RegExp[],
  parseDate: (text: string) => string | null,
): LabelledDateHit | null {
  for (const label of labels) {
    for (let index = 0; index < lines.length; index++) {
      const labelCell = lines[index].items.find(cell => label.test(cell.str))
      if (!labelCell) continue

      // Adaylar: aynı satır önce, sonra |ofset| küçükten büyüğe.
      const offsets = [0]
      for (let step = 1; step <= LINE_RADIUS; step++) offsets.push(-step, step)

      for (const offset of offsets) {
        const candidate = lines[index + offset]
        if (!candidate) continue
        const right = candidate.items
          .filter(cell => cell.x >= labelCell.x - LEFT_SLACK)
          // Etiketin kendisi değer olamaz.
          .filter(cell => !(offset === 0 && cell === labelCell))
          .sort((a, b) => a.x - b.x)
        if (right.length === 0) continue
        const joined = right.map(cell => cell.str).join(' ')
        const value = parseDate(joined)
        if (value) return { value, lineOffset: offset }
      }
    }
  }
  return null
}
