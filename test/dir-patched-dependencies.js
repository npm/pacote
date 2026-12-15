const t = require('tap')
const Arborist = require('@npmcli/arborist')
const fs = require('node:fs')
const { resolve } = require('node:path')
const DirFetcher = require('../lib/dir.js')

const loadActual = (path) => new Arborist({ path }).loadActual()
const me = t.testdir()

t.test('strips patchedDependencies from the packed package.json, preserving formatting', async t => {
  const original = JSON.stringify({
    name: 'patched-pkg',
    version: '1.0.0',
    main: 'index.js',
    patchedDependencies: { 'abbrev@2.0.0': 'patches/abbrev@2.0.0.patch' },
    license: 'MIT',
  }, null, 2) + '\n'
  const dir = t.testdir({
    'package.json': original,
    'index.js': 'module.exports = 1\n',
    patches: { 'abbrev@2.0.0.patch': 'the patch\n' },
  })
  const f = new DirFetcher(`file:${dir}`, { tree: await loadActual(dir) })
  const out = resolve(me, 'patched')
  await f.extract(out)

  const packed = fs.readFileSync(resolve(out, 'package.json'), 'utf8')
  t.notMatch(packed, /patchedDependencies/, 'patchedDependencies stripped from the tarball')
  const expected = JSON.stringify({
    name: 'patched-pkg', version: '1.0.0', main: 'index.js', license: 'MIT',
  }, null, 2) + '\n'
  t.equal(packed, expected, 'other fields and the 2-space formatting are preserved')
  // the source package.json on disk is never mutated
  t.equal(fs.readFileSync(resolve(dir, 'package.json'), 'utf8'), original, 'source package.json untouched')
})

t.test('leaves a package without patchedDependencies byte-identical', async t => {
  const original = '{\n  "name": "plain",\n  "version": "1.0.0",\n  "main": "index.js"\n}\n'
  const dir = t.testdir({ 'package.json': original, 'index.js': 'x\n' })
  const f = new DirFetcher(`file:${dir}`, { tree: await loadActual(dir) })
  const out = resolve(me, 'plain')
  await f.extract(out)
  t.equal(fs.readFileSync(resolve(out, 'package.json'), 'utf8'), original, 'unchanged when no patches are declared')
})

t.test('falls back to default formatting for a minified package.json', async t => {
  const dir = t.testdir({
    'package.json':
      '{"name":"min","version":"1.0.0","patchedDependencies":{"abbrev@2.0.0":"patches/a.patch"}}',
    'index.js': 'x\n',
    patches: { 'a.patch': 'p\n' },
  })
  const f = new DirFetcher(`file:${dir}`, { tree: await loadActual(dir) })
  const out = resolve(me, 'min')
  await f.extract(out)
  const packed = fs.readFileSync(resolve(out, 'package.json'), 'utf8')
  t.notMatch(packed, /patchedDependencies/, 'patchedDependencies stripped from a minified manifest')
  t.match(packed, /"name":\s*"min"/, 'the rest of the manifest still ships')
})

t.test('strips a package.json that is a hard link to a file packed before it', async t => {
  const original = '{"name":"linked","version":"1.0.0","patchedDependencies":{"abbrev@2.0.0":"patches/a.patch"}}'
  const dir = t.testdir({
    'package.json': original,
    patches: { 'a.patch': 'p\n' },
  })
  // index.js is packed before package.json, so package.json is planned as a link to it
  fs.linkSync(resolve(dir, 'package.json'), resolve(dir, 'index.js'))
  const f = new DirFetcher(`file:${dir}`, { tree: await loadActual(dir) })
  const out = resolve(me, 'linked')
  await f.extract(out)
  const packed = fs.readFileSync(resolve(out, 'package.json'), 'utf8')
  t.notMatch(packed, /patchedDependencies/, 'patchedDependencies stripped from a hard linked manifest')
  t.match(packed, /"name":\s*"linked"/, 'the rest of the manifest still ships')
  t.equal(fs.readFileSync(resolve(out, 'index.js'), 'utf8'), original, 'the other link is packed unchanged')
})

t.test('packs the stripped package.json with the header of the file on disk', async t => {
  const { entries } = require('tar')
  const header = async (tarball) => {
    for await (const entry of entries(tarball)) {
      if (entry.path === 'package/package.json') {
        const { mode, mtime, uid, gid, uname, gname } = entry
        return { mode, mtime, uid, gid, uname, gname }
      }
    }
  }
  for (const mode of [0o600, 0o755]) {
    const manifest = { name: 'modes', version: '1.0.0' }
    const dir = t.testdir({
      patched: {
        'package.json': JSON.stringify({
          ...manifest,
          patchedDependencies: { 'abbrev@2.0.0': 'patches/a.patch' },
        }),
        patches: { 'a.patch': 'p\n' },
      },
      plain: { 'package.json': JSON.stringify(manifest) },
    })
    const packed = {}
    for (const name of ['patched', 'plain']) {
      const path = resolve(dir, name)
      fs.chmodSync(resolve(path, 'package.json'), mode)
      const f = new DirFetcher(`file:${path}`, { tree: await loadActual(path) })
      packed[name] = await header(await f.tarball())
    }
    t.same(packed.patched, packed.plain, `mode ${mode.toString(8)}: same header as the file`)
    t.same(packed.patched.mtime, new Date('1985-10-26T08:15:00.000Z'), 'the fixed mtime')
  }
})
