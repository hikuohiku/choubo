import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeText, parseCsv, readText } from '../server/text.ts'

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

test('メールの差出人・日時・件名と、HTML だけの本文を読める', async () => {
  const b64 = (s: string) => Buffer.from(s).toString('base64')
  const html = '<style>p{}</style><p>合計&nbsp;<b>&yen;1,000</b></p><table><tr><td>税</td><td>&#165;100</td></tr></table>'
  const eml = `From: =?UTF-8?B?${b64('文具店')}?= <shop@example.com>\r\nDate: Mon, 31 Aug 2026 23:30:00 +0000\r\nSubject: =?UTF-8?B?${b64('領収書')}?=\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(html)}\r\n`
  assert.equal(await readText(new TextEncoder().encode(eml), 'mail'), '差出人: 文具店 <shop@example.com>\n日時: 2026/9/1 8:30:00\n件名: 領収書\n\n合計 ¥1,000\n\n税 ¥100')
})
