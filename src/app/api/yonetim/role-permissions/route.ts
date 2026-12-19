import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/service'
import { getCurrentAccess } from '@/lib/auth/authorization'
import { APP_MODULES } from '@/lib/auth/modules'

// Set<string> olarak tutulur: gelen gövdedeki serbest metin, 'as any' cast'i
// olmadan doğrudan sorgulanabilsin.
const MODULE_KEYS: ReadonlySet<string> = new Set<string>(APP_MODULES.map(module => module.key))

type PermissionBody = {
  rol_id?: string
  modul_adi?: string
  okuma?: boolean
  yazma?: boolean
  silme?: boolean
}

export async function PATCH(req: NextRequest) {
  const access = await getCurrentAccess()
  if (!access?.isAdmin) return NextResponse.json({ error: 'Yetkisiz' }, { status: 403 })

  const body = (await req.json()) as PermissionBody
  const { rol_id, modul_adi } = body

  if (!rol_id || !modul_adi) {
    return NextResponse.json({ error: 'Rol ve modül zorunlu' }, { status: 400 })
  }
  if (!MODULE_KEYS.has(modul_adi)) {
    return NextResponse.json({ error: 'Geçersiz modül' }, { status: 400 })
  }

  const okuma = body.okuma === true
  const yazma = okuma && body.yazma === true
  const silme = okuma && body.silme === true
  const payload = { rol_id, modul_adi, okuma, yazma, silme }

  const supabase = createServiceClient()
  const { data, error } = await supabase
    .from('modul_izinleri')
    .upsert(payload, { onConflict: 'rol_id,modul_adi' })
    .select('id, rol_id, modul_adi, okuma, yazma, silme')
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  // İzinler İKİ tabloda tutuluyor; ikincinin hatası yutuluyordu. Sonuç:
  // `modul_izinleri` güncelleniyor, `rol_yetkileri` eski kalıyor ve ekran
  // "kaydedildi" diyordu. Yetki tablolarının ayrışması sessizce oluyordu.
  const { error: mirrorError } = await supabase
    .from('rol_yetkileri')
    .upsert(payload, { onConflict: 'rol_id,modul_adi' })
  if (mirrorError) {
    return NextResponse.json(
      { error: `İzin yansıtılamadı (rol_yetkileri): ${mirrorError.message}` },
      { status: 500 },
    )
  }

  return NextResponse.json(data)
}
