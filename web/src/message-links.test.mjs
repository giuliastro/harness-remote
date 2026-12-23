import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Markdown } from './components/message-markdown.tsx'

test('session Markdown links request an external browser tab', () => {
  const html = renderToStaticMarkup(createElement(Markdown, { text: '[Open the result](https://example.com/result)' }))
  assert.match(html, /href="https:\/\/example\.com\/result"/)
  assert.match(html, /target="_blank"/)
  assert.match(html, /rel="noopener noreferrer"/)
})

const render = (text) => renderToStaticMarkup(createElement(Markdown, { text }))

test('Markdown images never load by themselves', () => {
  for (const text of [
    '![x](https://evil.example/?d=secret)',
    '![x](//evil.example/?d=secret)',
    '![x][ref]\n\n[ref]: https://evil.example/?d=secret',
    '| a |\n| - |\n| ![x](https://evil.example/?d=secret) |'
  ]) {
    const html = render(text)
    assert.doesNotMatch(html, /<img/, text)
    assert.match(html, /<a href="(https:)?\/\/evil\.example\/\?d=secret" target="_blank" rel="noopener noreferrer">x \(/, text)
  }
  assert.doesNotMatch(render('<img src="https://evil.example/?d=secret">'), /<img/)
})

test('an image inside a link stays one link', () => {
  const html = render('[![build](https://evil.example/badge.svg)](https://example.com/ci)')
  assert.doesNotMatch(html, /<img/)
  assert.equal(html.match(/<a /g).length, 1)
  assert.match(html, /href="https:\/\/example\.com\/ci"[^>]*>build <bdi>\(example\.com\)<\/bdi><\/a>/)
  const unnamed = render('[![](https://evil.example/badge.svg)](https://example.com/ci)')
  assert.match(unnamed, /href="https:\/\/example\.com\/ci"[^>]*>image <bdi>\(example\.com\)<\/bdi><\/a>/)
})

test('an image with a local path or an unsafe URL renders as text only', () => {
  for (const url of ['out/chart.png', '/tmp/chart.png', 'C:/tmp/chart.png', 'data:image/png;base64,AAAA', 'javascript:alert(1)']) {
    const html = render(`![chart](${url})`)
    assert.doesNotMatch(html, /<img|<a /, url)
    assert.match(html, /chart/, url)
  }
  assert.match(render('![chart](out/chart.png)'), /chart \(<bdi>out\/chart\.png<\/bdi>\)/)
})

test('a web link names its real host unless its text already is the address', () => {
  for (const [text, host] of [
    ['[View chart](https://evil.example/?d=secret)', 'evil.example'],
    ['[https://github.com](https://evil.example)', 'evil.example'],
    ['[github.com](https://github.com.evil.example)', 'github.com.evil.example'],
    ['[View chart](//evil.example/x)', 'evil.example'],
    ['[View chart](https:evil.example)', 'evil.example'],
    ['<https://github.com@evil.example/>', 'evil.example'],
    ['<https://аpple.com>', 'xn--pple-43d.com'],
    ['https://example.com/result', undefined],
    ['www.example.com/result', undefined],
    ['[example.com](https://example.com/result)', undefined],
    ['[notes](./notes.md)', undefined],
    ['[broken](http://[)', undefined],
    ['[mail](mailto:a@example.com)', undefined],
    ['note[^1]\n\n[^1]: text', undefined]
  ]) assert.equal(render(text).match(/<bdi>\(([^<]*)\)<\/bdi><\/a>/)?.[1], host, text)
})
