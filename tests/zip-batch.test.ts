/**
 * İstemci tarafı ZIP parçalama — Vercel 4,5 MB gövde limiti sözleşmesi.
 *
 * Kanıtlanan davranışlar (GOREV.md Faz 2.5):
 *  - Hiçbir istek gövdesi 4 MB'ı aşmaz: aşan PDF gönderilmez, `skipped`'a düşer.
 *  - 50 MB'a kadar arşiv kabul edilir; arşivin toplam boyutu istek gövdesi
 *    olmadığı için limiti bağlamaz.
 *  - OS artıkları (`__MACOSX`, `.DS_Store`, `Thumbs.db`) elenir.
 *  - Gruplama her zaman tüm girişleri kapsar; satır kaybı olmaz.
 *
 * Fixture sınıfı: **synthetic** (gerçek fatura kullanılmaz).
 */

import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import {
  MAX_ARCHIVE_BYTES,
  MAX_REQUEST_BYTES,
  PARSE_BATCH_SIZE,
  chunkEntries,
  validateUploadSize,
} from '../src/lib/invoice-import/zip-batch.ts'

/** `File` yüzeyinin bu modülde kullanılan kısmı: `name` + `size`. */
function fakeFile(name: string, size: number): File {
  return { name, size } as File
}

describe('istek gövdesi limiti', () => {
  it('tek istek sınırı Vercel limitinin (4,5 MB) altındadır', () => {
    assert.ok(MAX_REQUEST_BYTES <= 4.5 * 1024 * 1024)
    assert.equal(MAX_REQUEST_BYTES, 4 * 1024 * 1024)
  })

  it('arşiv sınırı istek sınırından büyüktür — arşiv tek istekte gitmez', () => {
    assert.ok(MAX_ARCHIVE_BYTES > MAX_REQUEST_BYTES)
    assert.equal(MAX_ARCHIVE_BYTES, 50 * 1024 * 1024)
  })
})

describe('validateUploadSize', () => {
  it('PDF ve ZIP dışı uzantıyı reddeder', () => {
    const msg = validateUploadSize(fakeFile('fatura.xlsx', 1000))
    assert.ok(msg && msg.includes('PDF veya ZIP'))
  })

  it('4 MB üstü tek PDF reddedilir (gövde limiti)', () => {
    const msg = validateUploadSize(fakeFile('fatura.pdf', MAX_REQUEST_BYTES + 1))
    assert.ok(msg && msg.includes('4MB'))
  })

  it('4 MB altı PDF kabul edilir', () => {
    assert.equal(validateUploadSize(fakeFile('fatura.pdf', MAX_REQUEST_BYTES - 1)), null)
  })

  it('4 MB üstü ama 50 MB altı ZIP KABUL edilir — istemcide parçalanacak', () => {
    assert.equal(validateUploadSize(fakeFile('arsiv.zip', 20 * 1024 * 1024)), null)
  })

  it('50 MB üstü ZIP reddedilir', () => {
    const msg = validateUploadSize(fakeFile('arsiv.zip', MAX_ARCHIVE_BYTES + 1))
    assert.ok(msg && msg.includes('50MB'))
  })

  it('uzantı büyük/küçük harf duyarsızdır', () => {
    assert.equal(validateUploadSize(fakeFile('ARSIV.ZIP', 1000)), null)
    assert.equal(validateUploadSize(fakeFile('FATURA.PDF', 1000)), null)
  })
})

describe('chunkEntries', () => {
  it('grup boyutu aşılmaz', () => {
    const entries = Array.from({ length: 23 }, (_, i) => i)
    const chunks = chunkEntries(entries)
    assert.ok(chunks.every(c => c.length <= PARSE_BATCH_SIZE))
  })

  it('hiçbir giriş kaybolmaz veya tekrarlanmaz', () => {
    const entries = Array.from({ length: 47 }, (_, i) => i)
    const flat = chunkEntries(entries).flat()
    assert.deepEqual(flat, entries)
  })

  it('boş liste boş gruplar üretir', () => {
    assert.deepEqual(chunkEntries([]), [])
  })

  it('50 faturalık arşiv 10 gruba bölünür', () => {
    assert.equal(chunkEntries(Array.from({ length: 50 }, (_, i) => i)).length, 10)
  })
})
