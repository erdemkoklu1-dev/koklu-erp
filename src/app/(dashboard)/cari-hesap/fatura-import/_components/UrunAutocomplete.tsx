'use client'
import { useEffect, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'

// ── Ürün Autocomplete ───────────────────────────────────────────
export type UrunSuggestion = {
  id: string
  ad: string
  kdv_haric_fiyat: number | null
  birim: string | null
}

export function UrunAutocomplete({
  value,
  onChange,
  onSelect,
  className = '',
}: {
  value: string
  onChange: (v: string) => void
  onSelect: (u: UrunSuggestion) => void
  className?: string
}) {
  const supabase = createClient()
  const [open, setOpen] = useState(false)
  const [suggestions, setSuggestions] = useState<UrunSuggestion[]>([])
  const [dropStyle, setDropStyle] = useState<React.CSSProperties>({})
  const inputRef = useRef<HTMLInputElement>(null)
  const dropRef = useRef<HTMLDivElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (
        inputRef.current && !inputRef.current.contains(e.target as Node) &&
        dropRef.current && !dropRef.current.contains(e.target as Node)
      ) setOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [])

  function calcPos() {
    if (!inputRef.current) return
    const r = inputRef.current.getBoundingClientRect()
    const spaceBelow = window.innerHeight - r.bottom
    const up = spaceBelow < 220 && r.top > 220
    setDropStyle(up
      ? { position: 'fixed', bottom: window.innerHeight - r.top + 2, left: r.left, width: r.width, zIndex: 9999 }
      : { position: 'fixed', top: r.bottom + 2, left: r.left, width: r.width, zIndex: 9999 }
    )
  }

  function handleChange(v: string) {
    onChange(v)
    clearTimeout(timer.current)
    if (!v.trim()) { setSuggestions([]); setOpen(false); return }
    timer.current = setTimeout(async () => {
      const { data } = await supabase
        .from('urunler')
        .select('id, ad, kdv_haric_fiyat, birim')
        .eq('aktif', true)
        .ilike('ad', `%${v}%`)
        .limit(8)
      setSuggestions(data ?? [])
      calcPos()
      setOpen(true)
    }, 220)
  }

  return (
    <>
      <input
        ref={inputRef}
        value={value}
        onChange={e => handleChange(e.target.value)}
        onFocus={() => { if (suggestions.length > 0) { calcPos(); setOpen(true) } }}
        className={className}
        autoComplete="off"
      />
      {open && (
        <div
          ref={dropRef}
          style={dropStyle}
          className="bg-white dark:bg-gray-800 border rounded-lg shadow-xl max-h-52 overflow-y-auto"
        >
          {suggestions.length === 0 ? (
            <div className="px-3 py-2 text-xs text-gray-400">Sonuç bulunamadı, manuel giriş yapabilirsiniz</div>
          ) : (
            suggestions.map(u => (
              <button
                key={u.id}
                type="button"
                onMouseDown={e => { e.preventDefault(); onSelect(u); setOpen(false) }}
                className="w-full text-left px-3 py-2 text-xs hover:bg-gray-100 dark:hover:bg-gray-700 flex justify-between gap-2"
              >
                <span className="truncate">{u.ad}</span>
                {u.kdv_haric_fiyat != null && (
                  <span className="text-gray-400 whitespace-nowrap shrink-0">
                    {u.kdv_haric_fiyat.toLocaleString('tr-TR', { minimumFractionDigits: 2 })} ₺
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      )}
    </>
  )
}
