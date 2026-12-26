const t = require('tap')
const fs = require('node:fs')
const { relative, resolve, basename } = require('node:path')
const cacache = require('cacache')
const { Minipass } = require('minipass')
const npa = require('npm-package-arg')
// FUN FACT if we require FileFetcher first the code can't run cause of a circular dependency
const Fetcher = require('../lib/fetcher.js')
// we actually use a file fetcher for this, because we need implementations
const FileFetcher = require('../lib/file.js')
const abbrevMani = require('./fixtures/abbrev-manifest-min.json')
const cleanSnapshot = require('./helpers/clean-snapshot.js')
const scriptMode = require('./helpers/script-mode.js')

const byDigest = cacache.get.stream.byDigest

fs.utimes = () => {
  throw new Error('do not call utimes')
}
fs.futimes = () => {
  throw new Error('do not call futimes')
}
fs.utimesSync = () => {
  throw new Error('do not call utimesSync')
}
fs.futimesSync = () => {
  throw new Error('do not call futimesSync')
}

t.cleanSnapshot = str => cleanSnapshot(str)

const me = t.testdir()
const abbrev = resolve(__dirname, 'fixtures/abbrev-1.1.1.tgz')
const abbrevspec = `file:${relative(process.cwd(), abbrev)}`
const weird = resolve(__dirname, 'fixtures/weird-pkg.tgz')
const weirdspec = `file:${relative(process.cwd(), weird)}`
const cache = resolve(me, 'cache')

t.teardown(async () => {
  fs.rmSync(me, { recursive: true, force: true, maxRetries: 3 })
})

t.test('do not mutate opts object passed in', t => {
  const opts = {}
  const f = new FileFetcher(abbrevspec, opts)
  f.integrity = 'sha512-somekindofintegral'
  t.strictSame(opts, {})
  t.match(f.integrity, {
    sha512: [
      {
        source: 'sha512-somekindofintegral',
        digest: 'somekindofintegral',
        algorithm: 'sha512',
        options: [],
      },
    ],
  })
  t.end()
})

t.test('snapshot the npmInstallCmd and npmInstallConfig', async t => {
  t.formatSnapshot = o => !Array.isArray(o) ? undefined
    : o.map(s => s.replace(/^--cache=.*/, '--cache={CACHE}'))
  const def = new FileFetcher(abbrevspec, { fullReadJson: true })
  t.equal(def.npmBin, 'npm', 'use default npm bin')
  t.matchSnapshot(def.npmInstallCmd, 'default install cmd')
  t.matchSnapshot(def.npmCliConfig, 'default install config')
  t.not(basename(def.npmCliConfig[0]), '_cacache',
    'do not have a _cacache folder on cache config passed to npm cli')
  t.equal(basename(def.cache), '_cacache',
    'have a _cacache folder on default pacote config itself')
  const bef = new FileFetcher(abbrevspec, {
    before: new Date('1979-07-01T19:10:00.000Z'),
  })
  t.equal(bef.npmBin, 'npm', 'use default npm bin')
  t.matchSnapshot(bef.npmInstallCmd, 'default install cmd with before')
  t.matchSnapshot(bef.npmCliConfig, 'default install config with before')
  const yarn = new FileFetcher(abbrevspec, {
    npmBin: 'yarn',
    npmInstallCmd: ['install', 'blerg'],
    npmCliConfig: ['--some', '--yarn', '--stuff'],
  })
  t.equal(yarn.npmBin, 'yarn', 'use default yarn bin')
  t.matchSnapshot(yarn.npmInstallCmd, 'customized npmInstallCmd')
  t.matchSnapshot(yarn.npmCliConfig, 'yarn style cli config stuff')
})

t.test('tarball data', async t => {
  const dataWithout = await new FileFetcher(abbrevspec, { cache }).tarball()
  t.equal(dataWithout.toString('hex'), fs.readFileSync(abbrev, 'hex'), 'without integrity')
  t.equal(dataWithout.integrity, abbrevMani._integrity, 'integrity calculated')

  const dataWith = await new FileFetcher(abbrevspec, {
    cache,
    integrity: abbrevMani._integrity,
  }).tarball()
  t.same(dataWith, fs.readFileSync(abbrev), 'with integrity')
})

t.test('tarballFile', t => {
  const target = resolve(me, 'tarball-file')

  t.test('basic', async t => {
    await new FileFetcher(abbrevspec, { cache })
      .tarballFile(target + '/basic/1.tgz')

    await new FileFetcher(abbrevspec, { cache })
      .tarballFile(target + '/basic/2.tgz')

    const one = fs.readFileSync(target + '/basic/1.tgz')
    const two = fs.readFileSync(target + '/basic/2.tgz')
    const expect = fs.readFileSync(abbrev)
    t.equal(one.toString('hex'), expect.toString('hex'), '1.tgz')
    t.equal(two.toString('hex'), expect.toString('hex'), '2.tgz')
    t.end()
  })

  t.test('fs read stream error', async t => {
    const ErrorFileFetcher = t.mock('../lib/file.js', {
      'node:fs': {
        ...fs,
        createReadStream: (...args) => {
          const stream = fs.createReadStream(...args)
          stream.once('open', () => stream.destroy(new Error('poop')))
          return stream
        },
      },
    })

    await t.rejects(new ErrorFileFetcher(abbrevspec, { cache })
      .tarballFile(target + '/err.tgz'), { message: 'poop' }, 'tarballFile')

    await t.rejects(new ErrorFileFetcher(abbrevspec, { cache })
      .tarball(), { message: 'poop' }, 'tarball stream')
  })

  t.test('fs write stream error', t => {
    const fsm = require('fs-minipass')
    const WriteStream = fsm.WriteStream
    fsm.WriteStream = class extends WriteStream {
      emit (ev, data) {
        if (ev === 'close') {
          super.emit('error', new Error('poop'))
        } else {
          super.emit(ev, data)
        }
      }
    }

    return t.rejects(new FileFetcher(abbrevspec, { cache })
      .tarballFile(target + '/err.tgz'), { message: 'poop' })
      .then(() => fsm.WriteStream = WriteStream)
  })

  // Blocks removal of the test directory on Windows
  t.test('file not found', { skip: process.platform === 'win32' }, t => {
    const f = abbrev + '-not-found.tgz'
    return t.rejects(new FileFetcher(f, { cache })
      .tarballFile(target + '/not-found.tgz'), {
      message: `no such file or directory, open '${f}'`,
      errno: Number,
      code: 'ENOENT',
      syscall: 'open',
      path: f,
    })
  })

  t.end()
})

t.test('extract', t => {
  const target = resolve(me, 'extract')

  const check = sub => (result) => {
    const { resolved, integrity } = result
    t.test(sub, t => {
      t.equal(resolved, abbrev, 'resolved to filename')
      t.equal(integrity, abbrevMani._integrity, 'integrity match')
      const pj = require(`${target}/${sub}/package.json`)
      t.equal(pj.name, 'abbrev', 'name in package.json')
      t.equal(pj.version, '1.1.1', 'version in package.json')
      t.end()
    })
  }

  return new FileFetcher(abbrevspec, { cache }).extract(target + '/uncached')
    .then(check('uncached'))
    .then(() => new FileFetcher(abbrevspec, {
      cache,
      integrity: abbrevMani._integrity,
      resolved: abbrev,
    }).extract(target + '/cached'))
    .then(check('cached'))
    .then(() => {
      // test a bad cache entry
      cacache.get.stream.byDigest = () => {
        const badstream = new Minipass()
        badstream.name = 'BAD STREAM'
        badstream.write(fs.readFileSync(abbrev))
        badstream.end('wrong content, not even a tarball ffs')
        return badstream
      }
      const logs = []
      const onlog = (...l) => logs.push(l)
      process.on('log', onlog)
      return new FileFetcher(abbrevspec, {
        cache,
        integrity: abbrevMani._integrity,
        preferOnline: false,
      }).extract(target + '/badcache')
        .then(({ resolved, integrity }) => {
          if (process.platform !== 'win32') {
            t.match(logs, [
              ['http',
                'cache',
                /file:test\/fixtures\/abbrev-1.1.1.tgz.*(cache hit)/,
              ],
              ['warn', 'tar', 'zlib: incorrect header check'],
              [
                'silly',
                'tar',
                {
                  message: 'zlib: incorrect header check',
                  errno: Number,
                  code: 'Z_DATA_ERROR',
                  recoverable: false,
                  tarCode: 'TAR_ABORT',
                },
              ],
              [
                'warn',
                'tarball',
                'cached data for file:test/fixtures/abbrev-1.1.1.tgz (sha512-' +
                'nne9/IiQ/hzIhY6pdDnbBtz7DjPTKrY00P/zvPSm5pOFkl6xuGrGnXn/VtTN' +
                'NfNtAfZ9/1RtehkszU9qcTii0Q==) seems to be corrupted. ' +
                'Refreshing cache.',
              ],
              [
                'silly',
                'tarball',
                'no local data for file:test/fixtures/abbrev-1.1.1.tgz. ' +
                'Extracting by manifest.',
              ],
            ], 'got expected logs')
          } else {
            t.match(logs, [
              ['http',
                'cache',
                /file:test\\fixtures\\abbrev-1.1.1.tgz.*(cache hit)/,
              ],
              ['warn', 'tar', 'zlib: incorrect header check'],
              [
                'silly',
                'tar',
                {
                  message: 'zlib: incorrect header check',
                  errno: Number,
                  code: 'Z_DATA_ERROR',
                  recoverable: false,
                  tarCode: 'TAR_ABORT',
                },
              ],
              [
                'warn',
                'tarball',
                'cached data for file:test\\fixtures\\abbrev-1.1.1.tgz (sha512-' +
                'nne9/IiQ/hzIhY6pdDnbBtz7DjPTKrY00P/zvPSm5pOFkl6xuGrGnXn/VtTN' +
                'NfNtAfZ9/1RtehkszU9qcTii0Q==) seems to be corrupted. ' +
                'Refreshing cache.',
              ],
              [
                'silly',
                'tarball',
                'no local data for file:test\\fixtures\\abbrev-1.1.1.tgz. ' +
                'Extracting by manifest.',
              ],
            ], 'got expected logs')
          }
          process.removeListener('log', onlog)
          cacache.get.stream.byDigest = byDigest
          return check('badcache')({ resolved, integrity })
        })
    })
    .then(() => {
      // test a non-retriable error.
      cacache.get.stream.byDigest = () => {
        const badstream = new Minipass()
        badstream.on('end', () => {
          throw new Error('poop')
        })
        badstream.end(fs.readFileSync(abbrev))
        return badstream
      }
      return t.rejects(new FileFetcher(abbrevspec, {
        cache,
        integrity: abbrevMani._integrity,
        preferOnline: false,
      }).extract(target + '/nonretriable'), { message: 'poop' })
    })
    .then(() => cacache.get.stream.byDigest = byDigest)

    .then(() => {
      const f = abbrev + '-not-here.tgz'
      // a non-retriable error that doesn't come from the cache
      return t.rejects(new FileFetcher(f, { cache })
        .extract(target + '/file-not-found'), {
        message: `no such file or directory, open '${f}'`,
        errno: Number,
        code: 'ENOENT',
        syscall: 'open',
        path: f,
      })
    })

    .then(() => {
      const logs = []
      const onlog = (...l) => logs.push(l)
      process.on('log', onlog)
      return new FileFetcher(abbrevspec, {
        cache,
        integrity: 'sha512-0',
        resolved: abbrev,
      }).extract(target + '/unintegritous')
        .then(() => t.fail('expected failing promise'))
        .catch(er => {
          t.match(er, {
            message: 'sha512-0 ' +
              'integrity checksum failed when using sha512: wanted sha512-' +
              '0 but got sha512-nne9/IiQ/hzIhY6pdDnbBtz7DjPTKrY00P/zvPSm5p' +
              'OFkl6xuGrGnXn/VtTNNfNtAfZ9/1RtehkszU9qcTii0Q==. (2301 bytes)',
            code: 'EINTEGRITY',
            found: Object,
            expected: [
              {
                source: 'sha512-0',
                algorithm: 'sha512',
                digest: '0',
                options: [],
              },
            ],
            algorithm: 'sha512',
            sri: Object,
          }, 'got expected error')
          if (process.platform !== 'win32') {
            t.match(logs, [
              [
                'http',
                'cache',
                /file:test\/fixtures\/abbrev-1.1.1.tgz.*(cache hit)/,
              ],
              [
                'silly',
                'tarball',
                'no local data for file:test/fixtures/abbrev-1.1.1.tgz. ' +
                'Extracting by manifest.',
              ],
              [
                'warn',
                'tarball',
                'tarball data for file:test/fixtures/abbrev-1.1.1.tgz ' +
                '(sha512-0) seems to be corrupted. Trying again.',
              ],
              [
                'warn',
                'tarball',
                'tarball data for file:test/fixtures/abbrev-1.1.1.tgz ' +
                '(sha512-0) seems to be corrupted. Trying again.',
              ],
            ], 'got expected logs')
          } else {
            t.match(logs, [
              [
                'http',
                'cache',
                /file:test\\+fixtures\\+abbrev-1.1.1.tgz.*(cache hit)/,
              ],
              [
                'warn',
                'tar',
                'TAR_BAD_ARCHIVE: Unrecognized archive format',
              ],
              [
                'silly',
                'tar',
              ],
              [
                'warn',
                'tarball',
                'cached data for file:test\\fixtures\\abbrev-1.1.1.tgz ' +
                '(sha512-0) seems to be corrupted. Refreshing cache.',
              ],
              [
                'silly',
                'tarball',
                'no local data for file:test\\fixtures\\abbrev-1.1.1.tgz. ' +
                'Extracting by manifest.',
              ],
            ], 'got expected logs')
          }
          process.removeListener('log', onlog)
        })
    })
})

t.test('extract into folder that already has a package in it', async t => {
  const dir = t.testdir({
    'package.json': JSON.stringify({
      name: 'weird',
      version: '1.2.3',
      bundleDependencies: ['foo'],
      dependencies: {
        foo: '*',
        bar: '*',
      },
    }),
    node_modules: {
      '.bin': {
        foo: 'foo',
        bar: 'bar',
      },
      foo: {
        'package.json': JSON.stringify({
          bin: 'foo',
          name: 'foo',
          version: '1.2.3',
        }),
        'index.js': 'console.log("foo")',
      },
      bar: {
        bin: 'bar',
        'package.json': JSON.stringify({ name: 'bar', version: '1.2.3' }),
        'index.js': 'console.log("bar")',
      },
    },
  })
  // some weird thing with links and such
  // will remove weird and weird/foo bundle dep, but not weird/bar
  await new FileFetcher(weirdspec, { cache }).extract(dir)
  const missing = [
    'index-hardlink.js',
    'index-symlink.js',
    '.gitignore',
    'lib/.gitignore',
    'no-gitignore-here/.gitignore',
    'node_modules/foo',
    'node_modules/.bin/foo',
  ]
  missing.forEach(f =>
    t.throws(() => fs.statSync(dir + '/' + f), 'excluded or removed' + f))

  const present = [
    'no-gitignore-here/.npmignore',
    'node_modules/bar/package.json',
    'node_modules/bar/index.js',
    'node_modules/.bin/bar',
  ]
  present.forEach(f =>
    t.ok(fs.statSync(dir + '/' + f), 'still have file at ' + f))
})

t.test('a non-retriable cache error', t => {
  const mutateFS = require('mutate-fs')
  const data = fs.readFileSync(abbrev)
  const poop = new Error('poop')
  poop.code = 'LE_POOP'
  t.teardown(mutateFS.fail('read', poop))
  return cacache.put(cache, 'any-old-key', data, {
    integrity: abbrevMani._integrity,
  }).then(() => t.rejects(new FileFetcher(abbrev, {
    cache,
    integrity: abbrevMani._integrity,
  }).manifest(), poop))
})

t.test('before implies full metadata', t => {
  const f = new Fetcher('foo', { before: new Date('1979-07-01') })
  t.equal(f.fullMetadata, true)
  t.end()
})

t.test('various projectiles', t => {
  t.throws(() => new Fetcher(), { message: 'options object is required' })
  const f = new Fetcher('foo', {})
  // base class doesn't implement functionality
  const expect = {
    message: 'not implemented in this fetcher type: FetcherBase',
  }
  t.rejects(f.resolve(), expect)
  f.resolved = 'fooblz'
  t.resolveMatch(f.resolve(), 'fooblz', 'has resolved')
  t.rejects(f.extract('target'), expect)
  t.rejects(f.manifest(), expect)
  t.rejects(f.packument(), expect)
  t.rejects(f.tarball(), expect)
  const foo = npa('foo@bar')
  foo.type = 'blerg'
  t.throws(() => Fetcher.get(foo, {}), {
    message: 'Unknown spec type: blerg',
  })

  class KidFetcher extends Fetcher {
    get types () {
      return ['kid']
    }
  }
  t.throws(() => new KidFetcher('foo', {}), {
    message: `Wrong spec type (range) for KidFetcher. Supported types: kid`,
  })
  t.end()
})

t.test('fetcher.get', t => {
  const specToType = {
    foo: 'RegistryFetcher',
    'foo@bar': 'RegistryFetcher',
    'foo@1.2': 'RegistryFetcher',
    'foo@1.2.3': 'RegistryFetcher',
    'npm:foo@2': 'RegistryFetcher',
    '@foo/bar': 'RegistryFetcher',
    '@foo/bar@1.2': 'RegistryFetcher',
    '@foo/bar@1.2.3': 'RegistryFetcher',
    'foo.tgz': 'FileFetcher',
    '/path/to/foo': 'DirFetcher',
    'npm/foo': 'GitFetcher',
    'git+https://github.com/npm/foo': 'GitFetcher',
    'https://server.com/foo.tgz': 'RemoteFetcher',
  }
  for (const [spec, type] of Object.entries(specToType)) {
    t.equal(Fetcher.get(spec).type, type)
  }

  t.end()
})

t.test('allowX', t => {
  const allowTypes = [
    ['allowGit', 'npm/foo'],
    ['allowRemote', 'http://npmjs.org/package'],
    ['allowFile', './local.tgz'],
    ['allowDirectory', './local/dir'],
    ['allowRegistry', '@npmcli/test'],
    ['allowRegistry', '@npmcli/test@1.0.0'],
    ['allowRegistry', '@npmcli/test@latest'],
    ['allowRegistry', 'myalias@npm:@npmcli/test@1.2.3'],
  ]
  for (const [allowType, spec] of allowTypes) {
    t.test(`${allowType}: ${spec}`, t => {
      t.ok(Fetcher.get(spec), 'defaults')
      t.ok(Fetcher.get(spec, { [allowType]: 'all' }), `${allowType}: all`)
      t.ok(Fetcher.get(spec, { [allowType]: 'root', _isRoot: true }), `${allowType}: root`)
      t.throws(() => {
        Fetcher.get(spec, { [allowType]: 'none' })
      }, { code: `E${allowType.toUpperCase()}` })
      t.throws(() => {
        Fetcher.get(spec, { [allowType]: 'root' })
      }, { code: `E${allowType.toUpperCase()}` })
      t.throws(() => {
        Fetcher.get(spec, { [allowType]: 'root', _isRoot: false })
      }, { code: `E${allowType.toUpperCase()}` })
      t.end()
    })
  }
  t.end()
})

t.test('make bins executable', async t => {
  const file = resolve(__dirname, 'fixtures/bin-object.tgz')
  const spec = `file:${relative(process.cwd(), file)}`
  const f = new FileFetcher(spec, { registry: 'https://registry.npmjs.org///' })
  t.equal(f.registry, 'https://registry.npmjs.org')
  // simulate a fetcher that already has a manifest
  const manifest = require('./fixtures/bin-object/package.json')
  f.package = manifest
  const target = resolve(me, basename(file, '.tgz'))
  const res = await f.extract(target)
  t.matchSnapshot(res, 'results of unpack')
  t.equal(fs.statSync(target + '/script.js').mode & scriptMode(), scriptMode())
})

t.test('set integrity, pick default algo', t => {
  const opts = {
    integrity: 'sha1-foobar sha256-barbaz sha512-glorp',
    defaultIntegrityAlgorithm: 'sha256',
  }
  const f = new FileFetcher('pkg.tgz', opts)
  t.equal(f.pickIntegrityAlgorithm(), 'sha512')
  t.type(f.opts.integrity, Object)
  const i = f.integrity
  f.integrity = null
  t.equal(f.integrity, i, 'cannot remove integrity')
  const g = new FileFetcher('pkg.tgz', { defaultIntegrityAlgorithm: 'sha256' })
  t.equal(g.pickIntegrityAlgorithm(), 'sha256')
  t.end()
})

t.test('replace opts defaults to default registry', t => {
  const f = new FileFetcher('pkg.tgz', {
  })
  t.equal(f.replaceRegistryHost, 'registry.npmjs.org')
  t.end()
})
t.test('replace opts never', t => {
  const f = new FileFetcher('pkg.tgz', {
    replaceRegistryHost: 'never',
  })
  t.equal(f.replaceRegistryHost, 'never')
  t.end()
})
t.test('replace opts always', t => {
  const f = new FileFetcher('pkg.tgz', {
    replaceRegistryHost: 'always',
  })
  t.equal(f.replaceRegistryHost, 'always')
  t.end()
})

t.test('rejects a damaged gzip tarball with no integrity to check', async t => {
  // data that does not compress, after the end of the archive, puts the gzip
  // trailer well past the point where tar stops reading
  const zlib = require('node:zlib')
  const raw = zlib.gunzipSync(fs.readFileSync(abbrev))
  const data = zlib.gzipSync(Buffer.concat([raw, require('node:crypto').randomBytes(1 << 18)]))
  const badCrc = Buffer.from(data)
  badCrc[badCrc.length - 6] ^= 0xff
  const cases = {
    'trailer cut off': [data.subarray(0, -4), { code: 'Z_BUF_ERROR' }],
    'wrong crc': [badCrc, { code: 'Z_DATA_ERROR' }],
  }
  // read in small chunks, so that some arrive after tar stops reading
  const ChunkedFileFetcher = t.mock('../lib/file.js', {
    'node:fs': {
      ...fs,
      createReadStream: path => fs.createReadStream(path, { highWaterMark: 4096 }),
    },
  })
  // the cache write can finish after the rejection, so use the shared test dir
  const dir = resolve(me, 'damaged-gzip')
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, [tgz, expect]] of Object.entries(cases)) {
    const file = resolve(dir, `${name.replace(/ /g, '-')}.tgz`)
    fs.writeFileSync(file, tgz)
    for (const [read, F] of [['whole', FileFetcher], ['chunked', ChunkedFileFetcher]]) {
      const f = new F(`file:${file}`, { cache: resolve(dir, 'cache') })
      await t.rejects(f.extract(resolve(dir, `${name}-${read}`)), expect, `${name}, ${read}`)
    }
  }

  const file = resolve(dir, 'intact.tgz')
  fs.writeFileSync(file, data)
  const f = new ChunkedFileFetcher(`file:${file}`, { cache: resolve(dir, 'cache') })
  const res = await f.extract(resolve(dir, 'intact'))
  t.equal(res.integrity, require('ssri').fromData(data).toString(), 'integrity of the whole tarball')
  t.equal(require(resolve(dir, 'intact/package.json')).name, 'abbrev')
})

t.test('retries a damaged gzip tarball without keeping its integrity', async t => {
  const good = fs.readFileSync(abbrev)
  const bad = Buffer.from(good)
  bad[bad.length - 8] ^= 0xff
  const _ = require('../lib/util/protected.js')
  for (const [label, opts] of [
    ['uncached', {}],
    ['cached', { cache: resolve(me, 'gzip-retry-cache') }],
  ]) {
    let attempts = 0
    class RetryFileFetcher extends FileFetcher {
      [_.tarballFromResolved] () {
        const stream = new Minipass()
        setImmediate(() => stream.end(attempts++ === 0 ? bad : good))
        return stream
      }
    }
    const f = new RetryFileFetcher(abbrevspec, opts)
    const res = await f.extract(resolve(me, `gzip-retry-${label}`))
    t.equal(attempts, 2, `${label}: retried once`)
    t.equal(
      res.integrity,
      require('ssri').fromData(good).toString(),
      `${label}: integrity of successful tarball`
    )
  }
})

t.test('closes the local tarball before rejecting extraction', async t => {
  const tar = require('tar')
  const dir = t.testdir()
  const file = resolve(dir, 'local.tar')
  fs.writeFileSync(file, Buffer.alloc(128 * 1024))
  for (const useCache of [false, true]) {
    await t.test(useCache ? 'cached' : 'uncached', async t => {
      let reader
      let fd
      const er = new Error('extraction failed')
      const pauseReader = stream => {
        reader = stream
        stream.once('data', () => {
          fd = stream.fd
          stream.pause()
        })
        return stream
      }
      const LocalFetcher = t.mock('../lib/file.js', {
        'node:fs': {
          ...fs,
          createReadStream: path => pauseReader(fs.createReadStream(path, { highWaterMark: 1024 })),
        },
        tar: {
          ...tar,
          extract: async ({ input }) => {
            await input[Symbol.asyncIterator]().next()
            throw er
          },
        },
      })
      const f = new LocalFetcher(`file:${file}`, {
        cache: useCache && resolve(dir, 'cache'),
      })
      await t.rejects(f.extract(resolve(dir, 'out')), er)
      t.ok(reader.destroyed, 'reader was destroyed')
      t.type(fd, 'number', 'reader opened the local file')
      t.ok(reader.closed, 'file descriptor is closed')
    })
  }
})

t.test('stops reading a tarball after a gzip error', async t => {
  const _ = require('../lib/util/protected.js')
  const invalidGzip = Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 3, 0xff, 0xff])
  let yielded = 0
  let source
  class SlowFileFetcher extends FileFetcher {
    [_.tarballFromResolved] () {
      source = require('node:stream').Readable.from((async function * () {
        yield invalidGzip
        for (let i = 0; i < 80; i++) {
          await new Promise(done => setTimeout(done, 20))
          yielded++
          yield Buffer.alloc(1024)
        }
      })())
      return source
    }
  }
  const f = new SlowFileFetcher(abbrevspec, {})
  await t.rejects(f.extract(resolve(me, 'gzip-cancel')), { code: 'Z_DATA_ERROR' })
  t.ok(source.destroyed, 'the source was cancelled')
  await new Promise(done => setTimeout(done, 60))
  const afterCancellation = yielded
  await new Promise(done => setTimeout(done, 60))
  t.equal(yielded, afterCancellation, 'the source stopped yielding data')
  t.ok(yielded < 80, 'the rest of the source was not read')
})

t.test('does not duplicate source stream errors', async t => {
  const _ = require('../lib/util/protected.js')
  const er = new Error('source stream failed')
  class ErrorFileFetcher extends FileFetcher {
    get [_.cacheFetches] () {
      return false
    }

    [_.tarballFromResolved] () {
      const stream = new Minipass()
      stream.hasIntegrityEmitter = true
      stream[Symbol.asyncIterator] = () => ({
        next: () => new Promise((resolveNext, reject) => {
          setImmediate(() => {
            stream.emit('error', er)
            reject(er)
          })
        }),
      })
      return stream
    }
  }
  const logs = []
  const onlog = (...l) => logs.push(l)
  process.on('log', onlog)
  t.teardown(() => process.removeListener('log', onlog))
  const f = new ErrorFileFetcher(abbrevspec, {})
  await t.rejects(f.extract(resolve(me, 'stream-error')), er)
  t.same(logs.filter(([, prefix]) => prefix === 'tar'), [], 'the source error was not logged by tar')
})

t.test('does not emit cache errors after cancelling a source', async t => {
  const cacacheModule = require('cacache')
  const _ = require('../lib/util/protected.js')
  const originalPutStream = cacacheModule.put.stream
  // cacache rejects the partial data of a cancelled source when it ends
  class CacheStream extends Minipass {
    #finish
    #done = new Promise(finish => this.#finish = finish)
    promise () {
      return this.#done
    }

    end () {
      setImmediate(() => {
        this.emit('error', new Error('cache stream cancelled'))
        this.#finish()
      })
      return this
    }
  }
  cacacheModule.put.stream = () => new CacheStream()
  try {
    const errors = []
    class ErrorFileFetcher extends FileFetcher {
      [_.tarballFromResolved] () {
        const source = new Minipass()
        source.on('error', er => errors.push(er.message))
        setImmediate(() => source.emit('error', new Error('source stream failed')))
        return source
      }
    }
    const f = new ErrorFileFetcher(abbrevspec, { cache })
    await t.rejects(f.extract(resolve(me, 'cache-stream-error')), {
      message: 'source stream failed',
    })
    t.same(errors, ['source stream failed'], 'the cache error was not emitted')
  } finally {
    cacacheModule.put.stream = originalPutStream
  }
})

t.test('does not decompress a tarball more than once', async t => {
  const zlib = require('node:zlib')
  const raw = zlib.gunzipSync(fs.readFileSync(abbrev))
  const dir = t.testdir({
    'nested.tgz': zlib.gzipSync(fs.readFileSync(abbrev)),
    'zstd-in-gzip.tgz': zlib.gzipSync(zlib.zstdCompressSync(raw)),
    // npm-package-arg reads a .tgz name as a file
    'plain-zstd.tgz': zlib.zstdCompressSync(raw),
  })
  for (const name of ['nested.tgz', 'zstd-in-gzip.tgz']) {
    const f = new FileFetcher(`file:${resolve(dir, name)}`, { cache })
    await t.rejects(f.extract(resolve(dir, name.replace(/\./g, '-'))),
      { code: 'TAR_BAD_ARCHIVE' }, name)
  }
  const f = new FileFetcher(`file:${resolve(dir, 'plain-zstd.tgz')}`, { cache })
  await f.extract(resolve(dir, 'zst'))
  t.equal(require(resolve(dir, 'zst/package.json')).name, 'abbrev', 'extracts a zstd tarball')
})

t.test('extracts an uncompressed tarball', async t => {
  const dir = t.testdir()
  const file = resolve(dir, 'abbrev.tar')
  fs.writeFileSync(file, require('node:zlib').gunzipSync(fs.readFileSync(abbrev)))
  const f = new FileFetcher(`file:${file}`, { cache: resolve(dir, 'cache') })
  await f.extract(resolve(dir, 'out'))
  t.equal(require(resolve(dir, 'out/package.json')).name, 'abbrev')
})

t.test('extracts an uncompressed tarball with its first byte split', async t => {
  const _ = require('../lib/util/protected.js')
  const dir = t.testdir()
  const data = require('node:zlib').gunzipSync(fs.readFileSync(abbrev))
  class SplitFileFetcher extends FileFetcher {
    get [_.cacheFetches] () {
      return false
    }

    [_.tarballFromResolved] () {
      const stream = new Minipass()
      stream.write(data.subarray(0, 1))
      stream.end(data.subarray(1))
      return stream
    }
  }
  const f = new SplitFileFetcher(abbrevspec, { cache: false })
  await f.extract(resolve(dir, 'out'))
  t.equal(require(resolve(dir, 'out/package.json')).name, 'abbrev')
})

t.test('rejects a one-byte uncompressed tarball', async t => {
  const dir = t.testdir()
  const file = resolve(dir, 'short.tar')
  fs.writeFileSync(file, Buffer.from([0]))
  const f = new FileFetcher(`file:${file}`, { cache: resolve(dir, 'cache') })
  await t.rejects(f.extract(resolve(dir, 'out')), { code: 'TAR_BAD_ARCHIVE' })
})

t.test('extract does not hang on data after the end of the gzip stream', async t => {
  // gzip ends by itself at data that is not gzip, which comes later in
  // another chunk.  tar 7 extracts such a tarball.
  const ChunkedFileFetcher = t.mock('../lib/file.js', {
    'node:fs': {
      ...fs,
      createReadStream: path => fs.createReadStream(path, { highWaterMark: 1024 }),
    },
  })
  const dir = t.testdir({
    'trailing.tgz': Buffer.concat([fs.readFileSync(abbrev), Buffer.alloc(4096)]),
  })
  const f = new ChunkedFileFetcher(`file:${resolve(dir, 'trailing.tgz')}`, { cache })
  let timer
  const hang = new Promise(res => {
    timer = setTimeout(() => res('hang'), 5000)
  })
  const res = await Promise.race([f.extract(resolve(dir, 'out')), hang])
  clearTimeout(timer)
  t.not(res, 'hang', 'the extraction does not hang')
  t.equal(require(resolve(dir, 'out/package.json')).name, 'abbrev')
})

t.test('extract rejects EFBIG after writing part of an entry', async t => {
  const tar = require('tar')
  const error = Object.assign(new Error('file too large'), { code: 'EFBIG' })
  const open = async (path, ...args) => {
    const file = await fs.promises.open(path, ...args)
    if (basename(path) === 'abbrev.js') {
      const write = file.write.bind(file)
      file.write = async data => {
        await write(data.subarray(0, 1))
        throw error
      }
    }
    return file
  }
  const MockFileFetcher = t.mock('../lib/file.js', {
    tar: {
      ...tar,
      extract: opts => tar.extract({ ...opts, fs: { ...fs.promises, open } }),
    },
  })
  const f = new MockFileFetcher(abbrevspec, { cache: null })
  await t.rejects(f.extract(t.testdir()), { code: 'EFBIG', tarCode: 'TAR_ENTRY_ERROR' })
})

t.test('other tar entry warnings remain nonfatal', async t => {
  const tar = require('tar')
  const MockFileFetcher = t.mock('../lib/file.js', {
    tar: {
      ...tar,
      extract: opts => {
        opts.onwarn('TAR_ENTRY_ERROR', 'skipping entry', { code: 'TAR_ENTRY_ERROR' })
        return tar.extract(opts)
      },
    },
  })
  const f = new MockFileFetcher(abbrevspec, { cache: null })
  await t.resolves(f.extract(t.testdir()))
})

t.test('extract reads the tarball to its end when tar stops while a read waits', async t => {
  // tar can stop at the end of the archive while one of its reads waits for
  // the next chunk.  That read pauses the input at the next chunk, so the
  // rest must be read with another reader.  From npm/pacote#549.
  const tar = require('tar')
  let more
  const FileFetcherMocked = t.mock('../lib/file.js', {
    tar: {
      ...tar,
      extract: async ({ input }) => {
        const it = input[Symbol.asyncIterator]()
        await it.next()
        // a read that waits when tar stops
        it.next()
        await it.return()
        setImmediate(more)
      },
    },
  })
  const _ = require('../lib/util/protected.js')
  class ChunkFetcher extends FileFetcherMocked {
    get [_.cacheFetches] () {
      return false
    }

    [_.tarballFromResolved] () {
      const stream = new Minipass()
      stream.write(Buffer.from('archive'))
      // bytes after the end of the archive, after tar has stopped
      more = () => {
        stream.write(Buffer.from('after the archive'))
        stream.write(Buffer.from('more after the archive'))
        stream.end()
      }
      return stream
    }
  }
  const f = new ChunkFetcher(abbrevspec, { cache })
  f.package = { name: 'abbrev' }
  let timer
  const hang = new Promise(res => {
    timer = setTimeout(() => res('hang'), 5000)
  })
  const res = await Promise.race([f.extract(resolve(me, 'read-to-end')), hang])
  clearTimeout(timer)
  t.not(res, 'hang', 'the extraction does not hang')
  const all = Buffer.from('archiveafter the archivemore after the archive')
  t.equal(res.integrity, require('ssri').fromData(all).toString(), 'the integrity of all the bytes')
})

t.test('checks the integrity of data after the end of the archive', async t => {
  // tar stops at the end of the archive, and the rest of the tarball must
  // still be checked.  From npm/pacote#550.
  const good = fs.readFileSync(abbrev)
  const dir = t.testdir({
    'extra.tgz': Buffer.concat([good, require('node:zlib').gzipSync(Buffer.alloc(1024))]),
  })
  const f = new FileFetcher(`file:${resolve(dir, 'extra.tgz')}`, {
    cache: resolve(dir, 'cache'),
    integrity: require('ssri').fromData(good),
  })
  await t.rejects(f.extract(resolve(dir, 'out')), { code: 'EINTEGRITY' })
})

t.test('ends tar input and waits for extraction to settle on source error', async t => {
  const _ = require('../lib/util/protected.js')
  const failure = Object.assign(new Error('source failed'), { code: 'EIO' })
  const dir = t.testdir()
  let source
  let settled = false
  const MockFileFetcher = t.mock('../lib/file.js', {
    tar: {
      ...require('tar'),
      extract: async ({ input, cwd }) => {
        const reader = input[Symbol.asyncIterator]()
        await reader.next()
        source.emit('error', failure)
        await new Promise(done => setImmediate(done))
        t.equal((await reader.next()).done, true, 'tar can still read EOF')
        await fs.promises.writeFile(resolve(cwd, 'last-write'), 'complete')
        settled = true
      },
    },
  })
  class FailingFetcher extends MockFileFetcher {
    [_.tarballFromResolved] () {
      source = new Minipass()
      setImmediate(() => source.write(Buffer.from('archive')))
      return source
    }
  }
  const dest = resolve(dir, 'out')
  await t.rejects(new FailingFetcher(abbrevspec, {}).extract(dest), failure)
  t.ok(settled, 'the extractor finished before rejection')
})

t.test('rejects a gzip tarball above the decompression ratio limit', async t => {
  const tar = require('tar')
  const { Readable } = require('node:stream')
  const zeros = new tar.WriteEntry({ path: 'package/zeros.bin', size: 1 << 25 }, (function * () {
    for (let i = 0; i < 32; i++) {
      yield new Uint8Array(1 << 20)
    }
  })())
  const pkg = new tar.WriteEntry({ path: 'package/package.json' }, '{"name":"zeros","version":"1.0.0"}')
  const tgz = Buffer.concat(
    await Readable.fromWeb(tar.create({ gzip: { level: 9 } }, [pkg, zeros])).toArray()
  )
  t.ok(tgz.length * 1000 < (1 << 25), 'the ratio is more than 1000')
  const dir = t.testdir({ 'zeros.tgz': tgz })
  const f = new FileFetcher(`file:${resolve(dir, 'zeros.tgz')}`, { cache: resolve(dir, 'cache') })
  await t.rejects(f.extract(resolve(dir, 'out')), {
    code: 'TAR_ABORT',
    message: /^max decompression ratio exceeded:/,
  })
})

t.test('removes failed attempt output before retry', async t => {
  const tar = require('tar')
  const { Readable } = require('node:stream')
  const { gzipSync } = require('node:zlib')
  const _ = require('../lib/util/protected.js')
  const dir = t.testdir({
    node_modules: {
      '.bin': { victim: 'another package' },
      out: {
        node_modules: {
          existing: { 'keep.txt': 'keep' },
          '@scope': { kept: { 'keep.txt': 'keep' } },
        },
      },
    },
  })
  const dest = resolve(dir, 'node_modules/out')
  const first = Buffer.concat(await Readable.fromWeb(tar.create({ gzip: true }, [
    new tar.WriteEntry({ path: 'package/first-only.txt' }, 'discard'),
    // the unverified package.json must not decide what is removed
    new tar.WriteEntry({ path: 'package/package.json' },
      '{"name":"retry","version":"1.0.0","bin":{"victim":"first-only.txt"}}'),
    new tar.WriteEntry({ path: 'package/node_modules/added/a.txt' }, 'discard'),
    new tar.WriteEntry({ path: 'package/node_modules/@scope/added/a.txt' }, 'discard'),
    new tar.WriteEntry({ path: 'package/node_modules/@new/added/a.txt' }, 'discard'),
  ])).toArray())
  const bad = gzipSync('trailer')
  bad[bad.length - 8] ^= 1
  const good = Buffer.concat(await Readable.fromWeb(tar.create({ gzip: true }, [
    new tar.WriteEntry({ path: 'package/package.json' }, '{"name":"retry","version":"1.0.0"}'),
    new tar.WriteEntry({ path: 'package/node_modules/existing/add.txt' }, 'add'),
  ])).toArray())
  let finishFirst
  let attempts = 0
  const MockFileFetcher = t.mock('../lib/file.js', {
    tar: {
      ...tar,
      extract: async (opts) => {
        await tar.extract(opts)
        if (attempts === 1) {
          t.equal(fs.readFileSync(resolve(opts.cwd, 'first-only.txt'), 'utf8'), 'discard')
          finishFirst()
        }
      },
    },
  })
  class RetryFetcher extends MockFileFetcher {
    [_.tarballFromResolved] () {
      const stream = new Minipass()
      if (++attempts === 1) {
        setImmediate(() => stream.write(first))
        finishFirst = () => stream.end(bad)
      } else {
        setImmediate(() => stream.end(good))
      }
      return stream
    }
  }
  const f = new RetryFetcher(abbrevspec, { cache: resolve(dir, 'cache') })
  await f.extract(dest)
  t.equal(attempts, 2, 'retried once')
  t.notOk(fs.existsSync(resolve(dest, 'first-only.txt')), 'failed attempt output was discarded')
  t.notOk(fs.existsSync(resolve(dest, 'node_modules/added')), 'added dependency was removed')
  t.notOk(fs.existsSync(resolve(dest, 'node_modules/@scope/added')), 'added scoped dependency was removed')
  t.notOk(fs.existsSync(resolve(dest, 'node_modules/@new')), 'added scope was removed')
  t.equal(fs.readFileSync(resolve(dir, 'node_modules/.bin/victim'), 'utf8'), 'another package',
    'a bin of another package was not removed')
  t.equal(require(resolve(dest, 'package.json')).name, 'retry')
  t.equal(fs.readFileSync(resolve(dest, 'node_modules/existing/keep.txt'), 'utf8'), 'keep')
  t.equal(fs.readFileSync(resolve(dest, 'node_modules/@scope/kept/keep.txt'), 'utf8'), 'keep')
  t.equal(fs.readFileSync(resolve(dest, 'node_modules/existing/add.txt'), 'utf8'), 'add')
})

t.test('logs the error of the source, not the end of the tar input', async t => {
  const _ = require('../lib/util/protected.js')
  const tar = require('tar')
  const { Readable } = require('node:stream')
  const archive = Buffer.concat(await Readable.fromWeb(tar.create({}, [
    new tar.WriteEntry({ path: 'package/a.txt' }, Buffer.alloc(64 * 1024, 'a')),
  ])).toArray())
  const failure = Object.assign(new Error('aborted'), { code: 'ECONNRESET' })
  class ResetFetcher extends FileFetcher {
    get [_.cacheFetches] () {
      return false
    }

    [_.tarballFromResolved] () {
      const stream = new Minipass()
      setImmediate(() => {
        stream.write(archive.subarray(0, 4096))
        setImmediate(() => stream.emit('error', failure))
      })
      return stream
    }
  }
  const logs = []
  const onlog = (...l) => logs.push(l)
  process.on('log', onlog)
  t.teardown(() => process.removeListener('log', onlog))
  await t.rejects(new ResetFetcher(abbrevspec, {}).extract(t.testdir()), failure)
  t.same(logs.filter(([, prefix]) => prefix === 'tar'), [], 'tar logged nothing')
})

t.test('logs the gzip error of a truncated tarball', async t => {
  const dir = t.testdir({
    'truncated.tgz': fs.readFileSync(abbrev).subarray(0, -100),
  })
  const logs = []
  const onlog = (...l) => logs.push(l)
  process.on('log', onlog)
  t.teardown(() => process.removeListener('log', onlog))
  const f = new FileFetcher(`file:${resolve(dir, 'truncated.tgz')}`, {})
  await t.rejects(f.extract(resolve(dir, 'out')), {
    code: 'Z_BUF_ERROR',
    message: 'zlib: unexpected end of file',
    tarCode: 'TAR_ABORT',
    recoverable: false,
    cwd: resolve(dir, 'out'),
  })
  t.match(logs.filter(([level, prefix]) => level === 'warn' && prefix === 'tar'),
    [['warn', 'tar', 'zlib: unexpected end of file']], 'logged the gzip error once')
})

t.test('leaves nothing in the cache after a failed local extraction', async t => {
  const cacheState = require('./fixtures/cache-state.js')
  const data = await cacheState.doubleGzip()
  const dir = t.testdir({ 'double.tgz': data })
  for (const [name, integrity] of [['unknown', undefined], ['known', require('ssri').fromData(data)]]) {
    const cachePath = resolve(dir, `cache-${name}`)
    const f = new FileFetcher(`file:${resolve(dir, 'double.tgz')}`, { cache: cachePath, integrity })
    await t.rejects(f.extract(resolve(dir, name)), { code: 'TAR_BAD_ARCHIVE' }, name)
    const { fds, ...files } = await cacheState(cachePath)
    t.same(files, { tmp: [], entries: [], content: [] },
      `integrity ${name}: no temp files, entries or content`)
    t.same(fds, [], `integrity ${name}: no open files`, name === 'known' ? {
      todo: 'cacache does not close the temp file of a write that fails its integrity check',
    } : {})
  }
})

t.test('extracts a gzip tarball whose first byte arrives alone', async t => {
  const _ = require('../lib/util/protected.js')
  const data = fs.readFileSync(abbrev)
  const cases = {
    gzip: [data, null],
    'gzip in gzip': [require('node:zlib').gzipSync(data), { code: 'TAR_BAD_ARCHIVE' }],
  }
  const dir = t.testdir()
  for (const [name, [tgz, error]] of Object.entries(cases)) {
    for (const cached of [true, false]) {
      class SplitFetcher extends FileFetcher {
        [_.tarballFromResolved] () {
          const stream = new Minipass()
          setImmediate(() => {
            stream.write(tgz.subarray(0, 1))
            setImmediate(() => stream.end(tgz.subarray(1)))
          })
          return stream
        }
      }
      const label = `${name}, cache ${cached ? 'on' : 'off'}`
      const dest = resolve(dir, label.replace(/\W+/g, '-'))
      const f = new SplitFetcher(abbrevspec, cached ? { cache: resolve(dir, 'cache') } : {})
      if (error) {
        await t.rejects(f.extract(dest), error, label)
      } else {
        const result = await f.extract(dest)
        t.equal(result.integrity, require('ssri').fromData(data).toString(), `${label}: integrity`)
        t.equal(require(resolve(dest, 'package.json')).name, 'abbrev', `${label}: extracted`)
      }
    }
  }
})
