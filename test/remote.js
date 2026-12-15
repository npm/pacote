const t = require('tap')
const fs = require('node:fs')
const http = require('node:http')
const { resolve } = require('node:path')
const ssri = require('ssri')
const RemoteFetcher = require('../lib/remote.js')
const cacheState = require('./fixtures/cache-state.js')

const me = t.testdir()
const cache = resolve(me, 'cache')
const abbrev = resolve(__dirname, 'fixtures/abbrev-1.1.1.tgz')
const port = 12345 + (+process.env.TAP_CHILD_ID || 0)
const server = `http://localhost:${port}`

t.cleanSnapshot = str => str.split('' + port).join('{PORT}')

let abbrevIntegrity
let onSlowResponseClose
const requestLog = []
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
    if (req.url === '/404') {
      res.statusCode = 404
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ error: 'not found' }))
    } else if (req.url === '/not-tgz') {
      const nonTarData = Buffer.from('this is lovely data but not a tarball')
      res.setHeader('content-length', nonTarData.length + 2048)
      res.write(nonTarData)
      res.end(Buffer.alloc(2048))
    } else if (req.url === '/slow-gzip') {
      res.setHeader('content-type', 'application/octet-stream')
      res.write(Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 3, 0xff, 0xff]))
      const interval = setInterval(() => res.write(Buffer.alloc(1024)), 20)
      const timeout = setTimeout(() => res.end(), 2000)
      res.on('close', () => {
        clearInterval(interval)
        clearTimeout(timeout)
        onSlowResponseClose?.()
      })
    } else if (req.url === '/timeout') {
      res.statusCode = 200
      // your call is important to us
    } else {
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

t.test('cancels the response after a gzip error', async t => {
  let responseClosed
  const closed = new Promise(done => {
    responseClosed = done
  })
  onSlowResponseClose = responseClosed
  const f = new RemoteFetcher(`${server}/slow-gzip`, { cache })
  await t.rejects(f.extract(me + '/slow-gzip'), { code: 'Z_DATA_ERROR' })
  let timeout
  const didClose = await Promise.race([
    closed.then(() => true),
    new Promise(done => {
      timeout = setTimeout(() => done(false), 1000)
    }),
  ])
  clearTimeout(timeout)
  onSlowResponseClose = null
  t.equal(didClose, true, 'the HTTP response body was cancelled')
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

// a server of its own, so the tests do not share the fixed port
const serve = async (t, handler) => {
  const httpServer = http.createServer(handler)
  httpServer.listen(0)
  await require('node:events').once(httpServer, 'listening')
  t.teardown(() => {
    httpServer.closeAllConnections()
    httpServer.close()
  })
  return `http://localhost:${httpServer.address().port}`
}

t.test('leaves nothing in the cache after a failed download', async t => {
  const data = await cacheState.doubleGzip()
  const url = await serve(t, (req, res) => {
    res.setHeader('cache-control', 'max-age=432000')
    if (req.url === '/redirect.tgz') {
      res.writeHead(302, { location: '/archive.tgz?download=1' })
      return res.end()
    }
    res.setHeader('content-length', data.length)
    let offset = 0
    const send = () => {
      if (offset >= data.length) {
        return res.end()
      }
      res.write(data.subarray(offset, offset += 1 << 16))
      setTimeout(send, 5)
    }
    send()
  })
  const dir = t.testdir()
  for (const [name, integrity] of [['unknown', undefined], ['known', ssri.fromData(data)]]) {
    const cachePath = resolve(dir, `cache-${name}`)
    const tarball = integrity ? 'archive.tgz?download=1' : 'redirect.tgz'
    const f = new RemoteFetcher(`${url}/${tarball}`, { cache: cachePath, integrity })
    await t.rejects(f.extract(resolve(dir, name)), { code: 'TAR_BAD_ARCHIVE' }, name)
    t.same(await cacheState(cachePath), { tmp: [], entries: [], content: [], fds: [] },
      `integrity ${name}: no temp files, entries, content or open files`)
  }
})

t.test('aborts a download with the signal of the caller', async t => {
  const data = fs.readFileSync(abbrev)
  let onRequest
  const url = await serve(t, (req, res) => {
    res.setHeader('cache-control', 'max-age=432000')
    res.setHeader('content-length', data.length)
    res.write(data.subarray(0, 100))
    // finish late, so a download that is not aborted succeeds
    const finish = setTimeout(() => res.end(data.subarray(100)), 1000)
    res.on('close', () => clearTimeout(finish))
    onRequest?.()
  })
  // a signal of another implementation, as minipass-fetch accepts
  const polyfill = () => {
    const AbortSignal = class AbortSignal extends EventTarget {
      aborted = false
    }
    const signal = new AbortSignal()
    return {
      signal,
      abort: () => {
        signal.aborted = true
        signal.dispatchEvent(new Event('abort'))
      },
    }
  }
  const dir = t.testdir()
  for (const cached of [true, false]) {
    for (const [name, makeController] of [['native', () => new AbortController()], ['polyfill', polyfill]]) {
      const controller = makeController()
      onRequest = () => controller.abort()
      const f = new RemoteFetcher(`${url}/${name}-${cached}.tgz`, {
        ...(cached ? { cache: resolve(dir, `cache-${name}`) } : {}),
        signal: controller.signal,
      })
      await t.rejects(f.extract(resolve(dir, `${name}-${cached}`)), { name: 'AbortError' },
        `${name} signal, cache ${cached ? 'on' : 'off'}`)
    }
  }

  onRequest = null
  const aborted = polyfill()
  aborted.abort()
  await t.rejects(new RemoteFetcher(`${url}/aborted.tgz`, { signal: aborted.signal })
    .extract(resolve(dir, 'aborted')), { name: 'AbortError' }, 'aborted before the request')
})

t.test('works with a signal of another implementation', async t => {
  const AbortSignal = class AbortSignal extends EventTarget {
    aborted = false
  }
  const f = new RemoteFetcher(`${server}/abbrev.tgz`, {
    cache: resolve(t.testdir(), 'cache'),
    signal: new AbortSignal(),
  })
  const result = await f.extract(resolve(me, 'polyfill-signal'))
  t.equal(result.integrity, abbrevIntegrity.toString())
})

t.test('retries a complete response with a bad gzip trailer', async t => {
  const data = fs.readFileSync(abbrev)
  const bad = Buffer.from(data)
  bad[bad.length - 8] ^= 0xff
  const requests = {}
  const url = await serve(t, (req, res) => {
    requests[req.url] = (requests[req.url] || 0) + 1
    if (/^\/(?:cached|uncached)-cache-control-/.test(req.url)) {
      res.setHeader('cache-control', 'max-age=432000')
    }
    const body = requests[req.url] === 1 ? bad : data
    res.setHeader('content-length', body.length)
    res.end(body)
  })
  const dir = t.testdir()
  for (const cached of [true, false]) {
    for (const cacheControl of [true, false]) {
      for (const integrity of [ssri.fromData(data), undefined]) {
        const name = [
          cached ? 'cached' : 'uncached',
          cacheControl ? 'cache-control' : 'no-cache-control',
          integrity ? 'integrity' : 'no-integrity',
        ].join('-')
        const f = new RemoteFetcher(`${url}/${name}.tgz`, {
          ...(cached ? { cache: resolve(dir, `cache-${name}`) } : {}),
          integrity,
        })
        await f.extract(resolve(dir, name))
        t.equal(requests[`/${name}.tgz`], 2, `${name}: retried once`)
        t.equal(require(resolve(dir, name, 'package.json')).name, 'abbrev', `${name}: extracted`)
      }
    }
  }
})

t.test('discards a response that arrives after a cancellation', async t => {
  const _ = require('../lib/util/protected.js')
  const cachePath = resolve(t.testdir(), 'cache')
  await new RemoteFetcher(`${server}/abbrev.tgz`, { cache: cachePath }).tarball()
  // a cached response does not wait for the network, so it arrives even
  // when the request is aborted
  const stream = new RemoteFetcher(`${server}/abbrev.tgz`, { cache: cachePath })[_.tarballFromResolved]()
  const data = []
  stream.on('data', chunk => data.push(chunk))
  stream[_.cancelStream]()
  await new Promise(done => setTimeout(done, 100))
  t.same(data, [], 'the response was not read')
})
