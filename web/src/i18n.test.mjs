import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createTranslator, languageOptions, normalizeLanguage } from './i18n.ts'

assert.equal(normalizeLanguage('it'), 'it')
assert.equal(normalizeLanguage('zh-TW'), 'zh-TW')
assert.equal(normalizeLanguage('zh-CN'), 'zh-CN')
assert.equal(normalizeLanguage('zh-Hans'), 'zh-CN')
assert.equal(normalizeLanguage('zh'), 'zh-CN')
assert.equal(normalizeLanguage('zh-HK'), 'zh-TW')
assert.equal(normalizeLanguage('pt'), 'pt-BR')
assert.equal(normalizeLanguage('pt-BR'), 'pt-BR')
assert.equal(normalizeLanguage('pt_BR'), 'pt-BR')
assert.equal(normalizeLanguage('pt-PT'), 'pt-BR')
assert.equal(normalizeLanguage('fr'), 'en')
assert.ok(languageOptions.some((language) => language.code === 'zh-TW'))
assert.ok(languageOptions.some((language) => language.code === 'zh-CN'))
assert.ok(languageOptions.some((language) => language.code === 'pt-BR'))

const en = createTranslator('en')
const it = createTranslator('it')
const zh = createTranslator('zh-TW')
const zhCN = createTranslator('zh-CN')
const ptBR = createTranslator('pt-BR')

const source = readFileSync(new URL('./i18n.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const languageMarkers = [
  ['en', '  en: {'],
  ['it', '  it: {'],
  ['zh-TW', "  'zh-TW': {"],
  ['zh-CN', "  'zh-CN': {"],
  ['pt-BR', "  'pt-BR': {"]
]
const languageStarts = Object.fromEntries(languageMarkers.map(([code, marker]) => [code, source.indexOf(marker)]))
const languageEnd = source.indexOf('\n  }\n}\n\nexport const languageOptions', languageStarts['pt-BR']) + 4
const keysFor = (code, nextCode) => {
  const start = languageStarts[code]
  const end = nextCode ? languageStarts[nextCode] : languageEnd
  return [...source.slice(start, end).matchAll(/^\s*'([^']+)':/gm)]
    .map((match) => match[1])
    .filter((key) => !languageMarkers.some(([language]) => language === key))
}
const englishKeys = keysFor('en', 'it')
for (const [code, nextCode] of [['it', 'zh-TW'], ['zh-TW', 'zh-CN'], ['zh-CN', 'pt-BR'], ['pt-BR', null]]) {
  const translated = new Set(keysFor(code, nextCode))
  const missing = englishKeys.filter((key) => !translated.has(key))
  assert.deepEqual(missing, [], `${code} must translate every English i18n key`)
}

assert.equal(it('sf.scanAnotherMachine'), 'Scansiona un’altra macchina')
assert.equal(it('sf.viewSessions'), 'Vai alle sessioni')
assert.equal(zh('sf.scanAnotherMachine'), '掃描另一台機器')
assert.equal(zhCN('sf.scanAnotherMachine'), '扫描另一台机器')

// Unknown keys should remain visible during development instead of rendering blank UI.
assert.equal(en('missing.key'), 'missing.key')

assert.equal(en('settings.theme'), 'Theme')
assert.equal(it('settings.themeDark'), 'Scuro')
assert.equal(zh('settings.themeSystem'), '跟隨系統')
assert.equal(zhCN('settings.themeSystem'), '跟随系统')
assert.equal(ptBR('sf.scanAnotherMachine'), 'Escanear outra máquina')

assert.equal(en('sf.expandGroup', { name: 'web' }), 'Expand web Sessions')
assert.equal(it('sf.expandGroup', { name: 'web' }), 'Espandi le sessioni di web')
assert.equal(zh('sf.expandGroup', { name: 'web' }), '展開 web 的工作階段')
assert.equal(zhCN('sf.expandGroup', { name: 'web' }), '展开 web 的会话')
assert.equal(ptBR('sf.expandGroup', { name: 'web' }), 'Expandir Sessões de web')
assert.equal(en('sf.machineCount', { online: 1, total: 2 }), '1/2 machines')
assert.equal(it('sf.machineCount', { online: 1, total: 2 }), '1/2 macchine')

console.log('i18n tests passed')
