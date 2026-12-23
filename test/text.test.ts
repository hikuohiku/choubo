import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeText, parseCsv } from '../server/text.ts'

test('UTF-8（BOM あり・なし）と Shift_JIS のテキストを読める', () => {
  assert.equal(decodeText(new TextEncoder().encode('\ufeff領収書')), '領収書')
  assert.equal(decodeText(new TextEncoder().encode('領収書')), '領収書')
  assert.equal(decodeText(new Uint8Array([0x97, 0xcc, 0x8e, 0xfb, 0x8f, 0x91])), '領収書')
})

test('CSV の引用符・改行・空の値・末尾の改行を読める', () => {
  assert.deepEqual(parseCsv('a,b,c\r\n"1,234","改\n行","""x"""\r\n,,3\n\n4,,\n'), [['a', 'b', 'c'], ['1,234', '改\n行', '"x"'], ['', '', '3'], ['4', '', '']])
  assert.deepEqual(parseCsv('a,b'), [['a', 'b']])
  assert.deepEqual(parseCsv(''), [])
})
