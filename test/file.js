const t = require('tap')
const { relative, resolve, basename } = require('node:path')
const fs = require('node:fs')
const FileFetcher = require('../lib/file.js')
const cleanSnapshot = require('./helpers/clean-snapshot.js')
const scriptMode = require('./helpers/script-mode.js')

t.cleanSnapshot = str => cleanSnapshot(str)

const me = t.testdir({ cache: {} })
const cache = resolve(me, 'cache')
const abbrev = resolve(__dirname, 'fixtures/abbrev-1.1.1.tgz')
const abbrevspec = `file:${relative(process.cwd(), abbrev)}`

t.test('basic', async t => {
  const f = new FileFetcher(abbrevspec, { cache })
  t.same(f.types, ['file'])
  const fm = await f.manifest()
  t.matchSnapshot(fm, 'manifest')
  t.equal(fm, f.package)
  t.equal(await f.manifest(), fm, 'cached manifest')
  t.matchSnapshot(await f.packument(), 'packument')
  const pj = me + '/extract/package.json'
  t.matchSnapshot(await f.extract(me + '/extract'), 'extract')
  t.matchSnapshot(require(pj), 'package.json extracted')
  // just verify that the file is there.
  t.same(fs.readdirSync(resolve(cache, 'content-v2/sha512/9e/77')), [
    // eslint-disable-next-line max-len
    'bdfc8890fe1cc8858ea97439db06dcfb0e33d32ab634d0fff3bcf4a6e69385925eb1b86ac69d79ff56d4cd35f36d01f67dff546d7a192ccd4f6a7138a2d1',
  ], 'write cache content file')
})

const binString = resolve(__dirname, 'fixtures/bin-string.tgz')
const binObject = resolve(__dirname, 'fixtures/bin-object.tgz')
// this one actually doesn't need any help
const binGood = resolve(__dirname, 'fixtures/bin-good.tgz')

t.test('make bins executable', t => {
  const files = [binString, binObject, binGood]
  t.plan(files.length)
  files.forEach(file => t.test(basename(file, '.tgz'), async t => {
    const spec = `file:${relative(process.cwd(), file)}`
    const f = new FileFetcher(spec, {})
    const target = resolve(me, basename(file, '.tgz'))
    const res = await f.extract(target)
    t.matchSnapshot(res, 'results of unpack')
    t.equal(fs.statSync(target + '/script.js').mode & scriptMode(), scriptMode())
  }))
})

t.test('dont bork on missing script', async t => {
  const file = resolve(__dirname, 'fixtures/bin-missing.tgz')
  const spec = `file:${relative(process.cwd(), file)}`
  const f = new FileFetcher(spec, {})
  const target = resolve(me, basename(file, '.tgz'))
  await f.extract(target)
  t.throws(() => fs.statSync(target + '/script.js'), 'should be missing')
})

t.test('with readme', async t => {
  const f = new FileFetcher(abbrevspec, { cache, fullReadJson: true })
  t.same(f.types, ['file'])
  const fm = await f.manifest()
  delete fm.gitHead
  t.matchSnapshot(fm, 'manifest-slow-json')
  t.equal(fm, f.package)
  t.equal(await f.manifest(), fm, 'cached manifest')
  t.matchSnapshot(await f.packument(), 'packument-slow-json')
  const pj = me + '/extract/package.json'
  t.matchSnapshot(await f.extract(me + '/extract'), 'extract-slow-json')
  t.matchSnapshot(require(pj), 'package.json extracted slow json')
  // just verify that the file is there.
  t.same(fs.readdirSync(resolve(cache, 'content-v2/sha512/9e/77')), [
    // eslint-disable-next-line max-len
    'bdfc8890fe1cc8858ea97439db06dcfb0e33d32ab634d0fff3bcf4a6e69385925eb1b86ac69d79ff56d4cd35f36d01f67dff546d7a192ccd4f6a7138a2d1',
  ], 'write cache content file')
})

t.test('checks the integrity of data after the end of the archive', async t => {
  // tar stops at the end of the archive. The rest of the tarball must
  // still be read, so that its integrity is checked.
  const ssri = require('ssri')
  const good = fs.readFileSync(abbrev)
  const dir = t.testdir({
    'extra.tgz': Buffer.concat([good, require('node:zlib').gzipSync(Buffer.alloc(1024))]),
  })
  const f = new FileFetcher(`file:${resolve(dir, 'extra.tgz')}`, {
    cache: resolve(dir, 'cache'),
    integrity: ssri.fromData(good),
  })
  await t.rejects(f.extract(resolve(dir, 'out')), { code: 'EINTEGRITY' })
})
