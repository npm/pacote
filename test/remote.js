const t = require('tap')
const fs = require('node:fs')
const http = require('node:http')
const { resolve } = require('node:path')
const { Minipass } = require('minipass')
const ssri = require('ssri')
const RemoteFetcher = require('../lib/remote.js')

const me = t.testdir()
const cache = resolve(me, 'cache')
const abbrev = resolve(__dirname, 'fixtures/abbrev-1.1.1.tgz')
const port = 12345 + (+process.env.TAP_CHILD_ID || 0)
const server = `http://localhost:${port}`

t.cleanSnapshot = str => str.split('' + port).join('{PORT}')

let abbrevIntegrity
const requestLog = []
const hits = {}
t.test('start server', t => {
  const data = fs.readFileSync(abbrev)
  abbrevIntegrity = ssri.fromData(data)
  const httpServer = http.createServer((req, res) => {
    res.setHeader('cache-control', 'max-age=432000')
    res.setHeader('accept-ranges', 'bytes')
    res.setHeader('etag', '"a2177e7d2ad8d263e6c38e6fe8dd6f79"')
    res.setHeader('last-modified', 'Sat, 26 May 2018 16:03:07 GMT')
    res.setHeader('vary', 'Accept-Encoding')
    res.setHeader('connection', 'close')
    requestLog.push([req.url, req.headers])
    hits[req.url] = (hits[req.url] || 0) + 1
    if (req.url === '/404') {
      res.statusCode = 404
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: 'not found' }))
    } else if (req.url === '/not-tgz') {
      const nonTarData = Buffer.from('this is lovely data but not a tarball')
      res.setHeader('content-length', nonTarData.length + 2048)
      res.write(nonTarData)
      res.end(Buffer.alloc(2048))
    } else if (req.url === '/timeout') {
      res.statusCode = 200
      // your call is important to us
    } else if (req.url === '/corrupt-once.tgz' && hits[req.url] === 1) {
      const badData = Buffer.from('this is not a tarball')
      res.setHeader('content-type', 'application/octet-stream')
      res.setHeader('content-length', badData.length)
      res.end(badData)
    } else {
      if (req.url === '/created.tgz') {
        res.statusCode = 201
      } else if (req.url === '/multiple-choices.tgz') {
        res.statusCode = 300
      } else if (req.url === '/no-store.tgz') {
        res.setHeader('cache-control', 'no-store')
      }
      res.setHeader('content-type', 'application/octet-stream')
      res.setHeader('content-length', data.length)
      res.end(data)
    }
  })
  httpServer.listen(port, () => {
    t.parent.teardown(() => httpServer.close())
    t.end()
  })
})

t.test('packument', async t => {
  // const url = 'https://registry.npmjs.org/abbrev/-/abbrev-1.1.1.tgz'
  const url = `https://registry.npmjs.org/abbrev.tgz`
  const f = new RemoteFetcher(url, {
    registry: server,
    cache,
    preferOffline: true,
    headers: {
      'not-referer': 'http://example.com',
    },
    scope: '@npmcli',
    npmSession: 'foobarbaz',
  })
  // run twice to pull from cache the second time
  await t.resolveMatchSnapshot(f.packument(), 'packument')
  const f2 = new RemoteFetcher(`abbrev@${url}`, {
    registry: server,
    pkgid: `remote:abbrev@${url}`,
    cache,
  })
  await t.resolveMatchSnapshot(f2.packument(), 'packument 2')
  const version = require('../package.json').version
  t.equal(requestLog.length, 1, 'only one request hit the server')
  t.match(requestLog, [
    [
      '/abbrev.tgz',
      {
        connection: 'keep-alive',
        'user-agent': `pacote/${version} node/${process.version}`,
        'pacote-version': version,
        'pacote-req-type': 'tarball',
        'pacote-pkg-id': `remote:${server}/abbrev.tgz`,
        accept: '*/*',
        'accept-encoding': 'gzip,deflate',
        host: new URL(server).host,
        'npm-session': 'foobarbaz',
        'npm-scope': '@npmcli',
        'not-referer': 'http://example.com',
      },
    ],
  ])
  requestLog.length = 0
})

t.test('bad integrity', t => {
  const url = `${server}/abbrev.tgz`
  // eslint-disable-next-line max-len
  const integrity = 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='
  const f = new RemoteFetcher(url, { cache, integrity })
  return t.rejects(f.extract(me + '/bad-integrity'), {
    code: 'EINTEGRITY',
    sri: {
      sha512: [
        // create a buffer of nulls, the base64 is an endless scream
        // eslint-disable-next-line max-len
        { digest: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==' },
      ],
    },
  })
})

t.test('known integrity', async t => {
  const url = `${server}/abbrev.tgz`
  const f = new RemoteFetcher(url, { cache, integrity: abbrevIntegrity })
  await f.extract(me + '/good-integrity')
  t.same(f.integrity, abbrevIntegrity, 'got the right integrity back out')
})

t.test('bad integrity with a non-200 response', async t => {
  // eslint-disable-next-line max-len
  const integrity = 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='
  for (const name of ['created', 'multiple-choices']) {
    const f = new RemoteFetcher(`${server}/${name}.tgz`, {
      cache: resolve(me, `${name}-bad-cache`),
      integrity,
    })
    await t.rejects(f.extract(resolve(me, `${name}-bad-integrity`)), {
      code: 'EINTEGRITY',
      sri: {
        sha512: [
          // eslint-disable-next-line max-len
          { digest: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==' },
        ],
      },
    }, `${name} response is verified`)
  }
  // the response was extracted while it was being verified, so it is not
  // fetched again
  t.equal(hits['/multiple-choices.tgz'], 1, 'did not try again after extracting files')
})

t.test('known integrity with a non-200 response', async t => {
  // a sha1-only string catches any other algorithm being merged in
  const integrity = ssri.fromData(fs.readFileSync(abbrev), {
    algorithms: ['sha1'],
  }).toString()
  // use a fresh cache so the tarball is fetched rather than read by digest
  const f = new RemoteFetcher(`${server}/created.tgz`, {
    cache: resolve(me, 'created-good-cache'),
    integrity,
  })
  const res = await f.extract(resolve(me, 'created-good-integrity'))
  t.equal(res.integrity, integrity, 'integrity is unchanged')
})

t.test('integrity is computed for responses that are not cached', async t => {
  for (const name of ['no-store', 'created']) {
    const f = new RemoteFetcher(`${server}/${name}.tgz`, {
      cache: resolve(me, `${name}-manifest-cache`),
    })
    const mani = await f.manifest()
    t.equal(mani._integrity, String(abbrevIntegrity), `${name} integrity was computed`)
  }
})

t.test('do not record the integrity of a response that failed', async t => {
  const data = fs.readFileSync(abbrev)
  let attempts = 0
  const MockedRemoteFetcher = t.mock('../lib/remote.js', {
    'npm-registry-fetch': async () => {
      const body = new Minipass()
      if (attempts++) {
        setImmediate(() => body.end(data))
      } else {
        // like make-fetch-happen reading corrupted data from its cache: the
        // error is emitted before the end of the data
        setImmediate(() => {
          body.emit('error', Object.assign(new Error('corrupted'), { code: 'EINTEGRITY' }))
          body.end('this is not a tarball')
        })
      }
      return { body }
    },
  })
  const f = new MockedRemoteFetcher(`${server}/abbrev.tgz`, {
    cache: resolve(me, 'failed-response-cache'),
  })
  const mani = await f.manifest()
  t.equal(attempts, 2, 'tried again')
  t.equal(mani._integrity, String(abbrevIntegrity), 'integrity of the next response')
})

t.test('try again if no files were extracted', async t => {
  const f = new RemoteFetcher(`${server}/corrupt-once.tgz`, {
    cache: resolve(me, 'corrupt-once-cache'),
    integrity: String(abbrevIntegrity),
  })
  const res = await f.extract(resolve(me, 'corrupt-once'))
  t.equal(res.integrity, String(abbrevIntegrity), 'extracted the right tarball')
  t.equal(hits['/corrupt-once.tgz'], 2, 'fetched the tarball again')
})

t.test('an missing tarball', t => {
  const url = `${server}/404`
  const f = new RemoteFetcher(url, { cache })
  return t.rejects(f.extract(me + '/404'), {
    statusCode: 404,
    code: 'E404',
    body: { error: 'not found' },
    pkgid: `${server}/404`,
  })
})

t.test('not a tarball', t => {
  const url = `${server}/not-tgz`
  const f = new RemoteFetcher(url, { cache })
  return t.rejects(f.extract(me + '/not-tgz'), {
    code: 'TAR_BAD_ARCHIVE',
    message: 'Unrecognized archive format',
  })
})

t.test('get a timeout error from the http fetch', t => {
  const url = `${server}/timeout`
  const f = new RemoteFetcher(url, { cache: cache + '/fresh', timeout: 1 })
  return t.rejects(f.extract(me + '/timeout'), {
    name: 'FetchError',
    message: /timeout/,
    code: /FETCH_ERROR|ERR_SOCKET_TIMEOUT/,
  })
})

t.test('option replaceRegistryHost', rhTest => {
  const tnock = require('./fixtures/tnock')
  const { join } = require('path')
  const abbrevTGZ = fs.readFileSync(abbrev)

  rhTest.test('host should be replaced if set to always on npmjs registry', async ct => {
    const testdir = t.testdir()
    tnock(ct, 'https://registry.github.com')
      .get('/abbrev/-/abbrev-1.1.1.tgz')
      .reply(200, abbrevTGZ)

    const fetcher = new RemoteFetcher(
      'https://registry.npmjs.org/abbrev/-/abbrev-1.1.1.tgz',
      {
        registry: 'https://registry.github.com',
        cache: join(testdir, 'cache'),
        fullReadJson: true,
        replaceRegistryHost: 'always',
      })
    ct.equal(fetcher.replaceRegistryHost, 'always')
    const tarball = await fetcher.tarball()
    ct.match(tarball, abbrevTGZ)
  })

  rhTest.test('host should be replaced if set to always on other registry', async ct => {
    const testdir = t.testdir()
    tnock(ct, 'https://registry.github.com')
      .get('/abbrev/-/abbrev-1.1.1.tgz')
      .reply(200, abbrevTGZ)

    const fetcher = new RemoteFetcher(
      'https://registry.somethingelse.org/abbrev/-/abbrev-1.1.1.tgz',
      {
        registry: 'https://registry.github.com',
        cache: join(testdir, 'cache'),
        fullReadJson: true,
        replaceRegistryHost: 'always',
      })
    ct.equal(fetcher.replaceRegistryHost, 'always')
    const tarball = await fetcher.tarball()
    ct.match(tarball, abbrevTGZ)
  })

  rhTest.end()
})
