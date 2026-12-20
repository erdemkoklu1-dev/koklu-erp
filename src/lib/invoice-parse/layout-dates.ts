/**
 * Etiketli alanları (tarih, fatura no) **koordinatlardan** okur.
 *
 * ── NEDEN GEREKLİ ───────────────────────────────────────────────────────────
 * Etiket ile değeri metin katmanında yan yana durmayabilir. Gerçek corpus'tan
 * üç farklı kırılma:
 *
 *  1) Değer etiketin BİR ÜST satırında, etiketin kendi satırında yalnız saat:
 *       y=657   25:Vergi Dairesi: | 82:… | 484:04- | 499:12- | 515:2026
 *       y=648   25:VKN : | 51:… | 407:Fatura Tarihi: | 484:15:30:37
 *
 *  2) Etiketler ÜSTTE, değerler ALTTA (dikey iki satırlı tablo):
 *       y=554   65:Mersis No          | 368:Fatura Numarası
 *       y=544   65:0462 0216 1940 0016 | 368:HE02026000000391
 *     Metni satır satır birleştirip "etiketten sonraki metin" alan yöntem
 *     Mersis numarasını fatura numarasına yapıştırıyordu.
 *
 *  3) Etiket İKİ satıra bölünmüş, değer ARALARINDA:
 *       y=455   457:Fatura
 *       y=449   508:02-12-2026
 *       y=444   457:Tarihi:
 *
 * Buradaki yöntem yerleşime bakar: etiket hücresinin x'ini bulur (etiket aynı
 * sütunda birden çok satıra bölünmüşse birleştirir), komşu satırlarda
 * **etiketin sağında veya aynı sütununda** kalan hücrelerden değeri okur.
 * Etiketin SOLUNDA kalan hücreler (başka sütunun değerleri) hiç
 * değerlendirilmez — yanlış sütundan değer çalınmaz.
 *
 * Modül saftır: çözümleyici dışarıdan verilir, böylece `parsePdfBuffer` ile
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

/** Aynı sütun sayılacak x farkı (çok satırlı etiket birleştirme). */
const COLUMN_TOLERANCE = 12

export interface LabelledHit<T> {
  value: T
  /** Etiket satırına göre ofset: 0 aynı satır, -1 bir üst satır … */
  lineOffset: number
}

/**
 * Etiket adayları: hücrenin kendi metni ve aynı sütunda ALTINDAN devam eden
 * satırlarla birleştirilmiş hâlleri (`Fatura` + `Tarihi:`).
 */
function labelCandidates(lines: LayoutLine[], index: number, cell: LayoutCell): string[] {
  const candidates = [cell.str]
  let accumulated = cell.str
  for (let step = 1; step <= LINE_RADIUS; step++) {
    const next = lines[index + step]
    if (!next) break
    const sameColumn = next.items.find(other => Math.abs(other.x - cell.x) <= COLUMN_TOLERANCE)
    if (!sameColumn) continue
    accumulated = `${accumulated} ${sameColumn.str}`
    candidates.push(accumulated)
  }
  return candidates
}

/**
 * Etiketi taşıyan hücreyi bulup çevresindeki hücrelerden değeri çıkarır.
 *
 * `extract` `null` döndürdüğü sürece bir sonraki aday denenir; böylece
 * "tarih değil" veya "fatura numarası değil" kararı çağırana bırakılır.
 */
export function findLabelledFromLayout<T>(
  lines: LayoutLine[],
  labels: RegExp[],
  extract: (text: string) => T | null,
): LabelledHit<T> | null {
  for (const label of labels) {
    for (let index = 0; index < lines.length; index++) {
      const labelCell = lines[index].items.find(cell =>
        labelCandidates(lines, index, cell).some(candidate => label.test(candidate)))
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
          // Etiketin aynı sütundaki DEVAMI (`Fatura` + `Tarihi:`) değer değildir.
          //
          // Bu eleme yalnız etiket TEK BAŞINA eşleşmiyorken geçerlidir. Aksi
          // hâlde `Fatura Numarası` etiketinin tam altındaki GERÇEK değer de
          // "etiket devamı" sanılıp eleniyordu (birleşik metin yine etiketle
          // eşleştiği için) ve fatura numarası hiç okunamıyordu.
          .filter(cell => !(
            offset !== 0
            && Math.abs(cell.x - labelCell.x) <= COLUMN_TOLERANCE
            && !label.test(labelCell.str)
            && label.test(`${labelCell.str} ${cell.str}`)
          ))
          .sort((a, b) => a.x - b.x)
        if (right.length === 0) continue
        const value = extract(right.map(cell => cell.str).join(' '))
        if (value !== null && value !== undefined) return { value, lineOffset: offset }
      }
    }
  }
  return null
}

/** Geriye dönük uyumluluk: tarih alanları için ince sarmalayıcı. */
export function findLabelledDateFromLayout(
  lines: LayoutLine[],
  labels: RegExp[],
  parseDate: (text: string) => string | null,
): LabelledHit<string> | null {
  return findLabelledFromLayout(lines, labels, parseDate)
}
