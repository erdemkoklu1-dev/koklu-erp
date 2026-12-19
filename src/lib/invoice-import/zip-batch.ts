/**
 * İstemci tarafı ZIP parçalama — Vercel'in **4.5 MB istek gövdesi limiti** için.
 *
 * ── NEDEN İSTEMCİDE AÇILIYOR ────────────────────────────────────────────────
 * Vercel serverless fonksiyonlarına gönderilebilecek gövde 4.5 MB ile sınırlı.
 * 50 faturalık bir arşiv tek istekte gönderilemez. Bu yüzden ZIP tarayıcıda
 * açılır, PDF'ler küçük gruplar hâlinde **ayrı ayrı** POST edilir; her istek
 * gövdesi tek bir PDF kadardır.
 *
 * ── KAPATILAN AÇIK ──────────────────────────────────────────────────────────
 * Gelen fatura tarafı bu parçalamayı yapıyor, **giden fatura tarafı yapmıyordu**:
 * tüm ZIP tek istekte gönderiliyor ve 4 MB'ı aşan her arşiv "Dosya çok büyük"
 * ile reddediliyordu. İki yön artık aynı akışı kullanır.
 *
 * Modül saf ve bağımlılıksızdır (JSZip dinamik import edilir), tek tek PDF
 * gönderimini çağırana bırakır; böylece `node --test` altında doğrudan test
 * edilebilir.
 */

/** Tek bir isteğe sığabilecek en büyük PDF. Vercel limiti 4,5 MB. */
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024

/** İstemcide açılabilecek en büyük arşiv. */
export const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024

/** Aynı anda uçuşta olacak istek sayısı. */
export const PARSE_BATCH_SIZE = 5

/** Gruplar arası bekleme — sağlayıcı rate limitini zorlamamak için. */
export const PARSE_BATCH_DELAY_MS = 500

export interface ArchiveEntry {
  name: string
  blob: Blob
  size: number
}

export interface SkippedFile {
  name: string
  reason: string
}

export interface ExtractResult {
  entries: ArchiveEntry[]
  skipped: SkippedFile[]
}

/** OS artığı / gizli dosya mı? */
function isJunkPath(path: string): boolean {
  const lower = path.toLowerCase()
  return (
    path.startsWith('__MACOSX') ||
    lower.includes('/__macosx/') ||
    path.split('/').pop()?.startsWith('.') === true ||
    lower.endsWith('thumbs.db')
  )
}

/**
 * ZIP'i tarayıcıda açar; PDF girişlerini döndürür.
 *
 * Tek başına 4,5 MB'ı aşan PDF'ler **sessizce düşmez**: `skipped` listesine
 * anlaşılır bir sebeple eklenir ve kullanıcıya gösterilir.
 */
export async function extractPdfEntries(file: File): Promise<ExtractResult> {
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(file)
  const entries: ArchiveEntry[] = []
  const skipped: SkippedFile[] = []

  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue
    if (isJunkPath(path)) continue
    if (!path.toLowerCase().endsWith('.pdf')) continue
    const blob = await entry.async('blob')
    const name = path.split('/').pop() || path
    if (blob.size > MAX_REQUEST_BYTES) {
      skipped.push({
        name,
        reason: `Dosya tek istekte gönderilemeyecek kadar büyük (${(blob.size / 1024 / 1024).toFixed(1)}MB, sınır 4MB)`,
      })
      continue
    }
    entries.push({ name, blob, size: blob.size })
  }

  return { entries, skipped }
}

/** Girişleri `PARSE_BATCH_SIZE`'lık gruplara böler. */
export function chunkEntries<T>(entries: T[], size = PARSE_BATCH_SIZE): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < entries.length; i += size) {
    chunks.push(entries.slice(i, i + size))
  }
  return chunks
}

/** Yükleme öncesi boyut kontrolü; hata metni döner, sorun yoksa `null`. */
export function validateUploadSize(file: File): string | null {
  const lower = file.name.toLowerCase()
  if (!lower.endsWith('.zip') && !lower.endsWith('.pdf')) {
    return 'Yalnızca PDF veya ZIP dosyası yükleyebilirsiniz.'
  }
  if (lower.endsWith('.pdf') && file.size > MAX_REQUEST_BYTES) {
    return `PDF dosyası çok büyük (${(file.size / 1024 / 1024).toFixed(1)}MB). Maksimum 4MB.`
  }
  if (lower.endsWith('.zip') && file.size > MAX_ARCHIVE_BYTES) {
    return `ZIP dosyası çok büyük (${(file.size / 1024 / 1024).toFixed(1)}MB). Maksimum 50MB.`
  }
  return null
}
