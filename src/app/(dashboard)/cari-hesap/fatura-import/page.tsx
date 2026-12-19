'use client'
/**
 * e-Fatura içe aktarma sayfası — yalnız sekme kabuğu.
 *
 * Faz 2'de 3105 satırlık tek dosya, davranış değiştirilmeden parçalandı:
 *   _lib/shared.ts                 — ortak yardımcılar
 *   _lib/outgoing.ts               — giden fatura tipleri + durum hesabı
 *   _lib/incoming.ts               — gelen fatura tipleri + durum hesabı
 *   _components/IssueList.tsx      — eksik listesi (iki yön ortak)
 *   _components/UrunAutocomplete.tsx
 *   _components/PdfEditModal.tsx
 *   _components/GelenPdfEditModal.tsx
 *   _components/PdfFaturaImport.tsx
 *   _components/GelenPdfFaturaImport.tsx
 *
 * Durum mantığının tamamı `lib/invoice-import/preview-row-state.ts` içindedir;
 * iki yön de aynı `computeRowState` fonksiyonunu çağırır.
 */
import { Suspense, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { PdfFaturaImport } from './_components/PdfFaturaImport'
import { GelenPdfFaturaImport } from './_components/GelenPdfFaturaImport'

function TabContent() {
  const searchParams = useSearchParams()
  const rawTab = searchParams.get('tab')
  const initialTab: 'pdf' | 'gelen-pdf' = rawTab === 'gelen-pdf' ? 'gelen-pdf' : 'pdf'
  const [activeTab, setActiveTab] = useState<'pdf' | 'gelen-pdf'>(initialTab)

  return (
    <div className="flex flex-col h-full">
      <div className="bg-white dark:bg-gray-800 border-b px-6 flex-shrink-0">
        <nav className="flex gap-1 -mb-px">
          {[
            { id: 'pdf',       label: 'Giden Fatura Yükle' },
            { id: 'gelen-pdf', label: 'Gelen Fatura Yükle' },
          ].map(tab => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as 'pdf' | 'gelen-pdf')}
              className={`px-4 py-3 text-sm font-medium whitespace-nowrap border-b-2 transition-colors ${
                activeTab === tab.id
                  ? 'border-[#C8102E] text-[#C8102E]'
                  : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-800 hover:border-gray-300'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </nav>
      </div>
      {activeTab === 'pdf' ? <PdfFaturaImport /> : <GelenPdfFaturaImport />}
    </div>
  )
}

export default function EFaturaImportPage() {
  return (
    <Suspense fallback={<div className="p-6 text-center text-sm text-gray-400 dark:text-gray-500">Yükleniyor...</div>}>
      <TabContent />
    </Suspense>
  )
}
