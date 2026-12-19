/**
 * Geliştirme amaçlı ham parse çıktısı — **yalnız non-production**.
 *
 * Kullanım: POST /api/pdf-debug  (FormData: file = tek PDF)
 *
 * ── NEDEN KAPIYA ALINDI ─────────────────────────────────────────────────────
 * Bu endpoint kimlik doğrulaması yapmadan, yüklenen faturanın tüm ayrıştırılmış
 * içeriğini (unvan, VKN, adres, kalemler) geri döndürüyordu. Production'da açık
 * kalması, fatura içeriğinin oturumsuz biçimde okunabilmesi demekti. Artık
 * `NODE_ENV === 'production'` iken 404 döner; ham metin incelemesi yalnız local
 * geliştirmede mümkündür.
 *
 * UI'dan çağrılmaz (grep: çağıran yok); parse hatalarını yerelde incelemek için
 * bilinçli olarak korunmuştur.
 */
import { NextRequest, NextResponse } from 'next/server'
import { parsePdfBuffer } from '@/lib/parsePdfBuffer'

export const runtime = 'nodejs'

export async function POST(req: NextRequest) {
  if (process.env.NODE_ENV === 'production') {
    return NextResponse.json({ error: 'Bulunamadı' }, { status: 404 })
  }
  try {
    const fd = await req.formData()
    const file = fd.get('file')
    if (!(file instanceof File)) return NextResponse.json({ error: 'Dosya yok' }, { status: 400 })

    const mode = fd.get('mode') === 'gelen' ? 'gelen' : 'satis'
    const buffer = Buffer.from(await file.arrayBuffer())
    const parsed = await parsePdfBuffer(buffer, file.name, mode)
    return NextResponse.json({ parsed })
  } catch (e: unknown) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
