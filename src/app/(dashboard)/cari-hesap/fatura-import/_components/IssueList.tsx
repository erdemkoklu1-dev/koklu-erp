'use client'
import type { Issue } from '@/lib/invoice-import/preview-row-state'

/**
 * Satırın eksiklerini listeler.
 *
 * Tek bir mesaj alanı yerine liste kullanılır: şube eksikliği tarih/kalem
 * hatasının üzerine YAZILMAZ, ikisi birlikte görünür.
 */
export function IssueList({ issues, compact = false }: { issues: Issue[]; compact?: boolean }) {
  if (issues.length === 0) return null
  const blocking = issues.filter(i => i.severity === 'blocking')
  const warnings = issues.filter(i => i.severity === 'warning')
  const tooltip = issues.map(i => `• ${i.message}`).join('\n')

  if (compact) {
    return (
      <div className="mt-0.5 space-y-0.5" title={tooltip}>
        {blocking.slice(0, 2).map((issue, i) => (
          <div key={`b${i}`} className="break-words text-xs leading-snug text-red-600">{issue.message}</div>
        ))}
        {blocking.length > 2 && (
          <div className="text-xs leading-snug text-red-500">+{blocking.length - 2} eksik daha</div>
        )}
        {blocking.length === 0 && warnings.slice(0, 1).map((issue, i) => (
          <div key={`w${i}`} className="break-words text-xs leading-snug text-orange-600">{issue.message}</div>
        ))}
      </div>
    )
  }

  return (
    <ul className="space-y-1">
      {issues.map((issue, i) => (
        <li
          key={i}
          className={`text-xs leading-snug ${issue.severity === 'blocking' ? 'text-red-700' : 'text-orange-700'}`}
        >
          <span className="font-semibold">{issue.severity === 'blocking' ? 'Eksik' : 'Uyarı'}:</span>{' '}
          {issue.message}
        </li>
      ))}
    </ul>
  )
}
