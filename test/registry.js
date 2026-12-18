const t = require('tap')
const crypto = require('node:crypto')
const path = require('node:path')
const fs = require('node:fs')
const mr = require('npm-registry-mock')
const ssri = require('ssri')
const tnock = require('./fixtures/tnock')
// Stub out sigstore verification for testing to avoid needing to refresh the tuf cache
const RegistryFetcher = require('../lib/registry.js')
const npa = require('npm-package-arg')

const MockedRegistryFetcher = t.mock('../lib/registry.js', {
  sigstore: {
    verify: async (bundle, options) => {
      options.keySelector && options.keySelector()
      if (bundle.dsseEnvelope.payloadType === 'tlog-entry-mismatch') {
        throw new Error('bundle content and tlog entry do not match')
      }
      if (bundle.dsseEnvelope.signatures[0].sig === 'invalid-signature') {
        throw new Error('artifact signature verification failed')
      }
    },
  },
})

const port = 18000 + (+process.env.TAP_CHILD_ID || 0)
const me = t.testdir()
const registry = `http://localhost:${port}/`
const cache = me + '/cache'

let mockServer
t.before(() => {
  return new Promise((resolve, reject) => {
    mr({
      port,
      mocks: {
        get: {
          '/no-integrity/-/no-integrity-1.2.3.tgz': [
            200,
            `${__dirname}/fixtures/abbrev-1.1.1.tgz`,
          ],
        },
      },

      plugin (server) {
        server.get('/thing-is-not-here').many().reply(404, { error: 'not found' })
        server.get('/no-tarball').many().reply(200, {
          name: 'no-tarball',
          'dist-tags': { latest: '1.2.3' },
          versions: {
            '1.2.3': {
              name: 'no-tarball',
              version: '1.2.3',
            },
          },
        })
        server.get('/no-integrity').many().reply(200, {
          name: 'no-integrity',
          'dist-tags': { latest: '1.2.3' },
          versions: {
            '1.2.3': {
              name: 'no-integrity',
              version: '1.2.3',
              dist: {
                tarball: `${registry}no-integrity/-/no-integrity-1.2.3.tgz`,
              },
            },
          },
        })
      },
    }, (err, s) => {
      if (err) {
        return reject(err)
      }
      mockServer = s
      resolve()
    })
  })
})

t.teardown(() => {
  mockServer?.close()
})

t.test('underscore, no tag or version', t => {
  const f = new RegistryFetcher('underscore', { registry, cache, fullReadJson: true })

  return f.resolve().then(r => t.equal(r, `${registry}underscore/-/underscore-1.5.1.tgz`))
    .then(() => f.manifest()).then(m => {
      t.equal(m, f.package)
      t.match(m, { version: '1.5.1', _id: 'underscore@1.5.1' })
      return f.manifest().then(m2 => t.equal(m, m2, 'manifest cached'))
    })
    .then(() => f.extract(me + '/underscore'))
    .then(result => t.same(result, {
      resolved: `${registry}underscore/-/underscore-1.5.1.tgz`,
      // eslint-disable-next-line max-len
      integrity: 'sha1-0r3oF9F2/63olKtxRY5oKhS4bck= sha512-yOc7VukmA45a1D6clUn1mD7Mbc9LcVYAQEXNKSTblzha59hSFJ6cAt90JDoxh05GQnTPI9nk4wjT/I8C/nAMPw==',
      from: 'underscore@*',
    }))
})

t.test('scoped, no tag or version', t => {
  const f = new RegistryFetcher('@isaacs/namespace-test', { registry, cache })

  return f.resolve().then(r =>
    t.equal(r, `${registry}@isaacs/namespace-test/-/namespace-test-1.0.0.tgz`))
    .then(() => f.manifest()).then(m => t.match(m, { version: '1.0.0' }))
    .then(() => f.extract(me + '/namespace-test'))
    .then(result => t.same(result, {
      resolved: `${registry}@isaacs/namespace-test/-/namespace-test-1.0.0.tgz`,
      // eslint-disable-next-line max-len
      integrity: 'sha512-5ZYe1LgwHIaag0p9loMwsf5N/wJ4XAuHVNhSO+qulQOXWnyJVuco6IZjo+5u4ZLF/GimdHJcX+QK892ONfOCqQ==',
      from: '@isaacs/namespace-test@*',
    }))
})

t.test('provide invalid integrity, fails to unpack', async t => {
  const f = new RegistryFetcher('@isaacs/namespace-test', {
    registry,
    cache,
    // eslint-disable-next-line max-len
    integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
  })
  return t.rejects(f.extract(me + '/bad-integrity'), {
    code: 'EINTEGRITY',
  })
})

t.test('provide invalid integrity, fails to manifest', async t => {
  const f = new RegistryFetcher('@isaacs/namespace-test', {
    registry,
    cache,
    // eslint-disable-next-line max-len
    integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
  })
  return t.rejects(f.manifest(), {
    code: 'EINTEGRITY',
  })
})

t.test('provide different type of integrity, keeps the provided integrity', async t => {
  const f = new RegistryFetcher('@isaacs/namespace-test', {
    registry,
    cache,
    integrity: 'sha1-1111111111111111111111111111111111111111',
  })
  return f.manifest().then(mani =>
    t.equal(mani._integrity, 'sha1-1111111111111111111111111111111111111111'))
})

t.test('provided integrity is not replaced by registry integrity', t => {
  const original = fs.readFileSync(path.join(__dirname, 'fixtures/abbrev-1.1.1.tgz'))
  const substitute = fs.readFileSync(path.join(__dirname, 'fixtures/bin-string.tgz'))
  const integrity = (data, algorithm) =>
    ssri.fromData(data, { algorithms: [algorithm] }).toString()
  const tarballPath = '/pinned/-/pinned-1.0.0.tgz'

  // a host per test keeps unused optional mocks from leaking into other tests
  let hosts = 0
  const mockRegistry = (t, dist, tarball) => {
    const host = `https://pinned-${++hosts}.example.com`
    const server = tnock(t, host)
    server.get('/pinned').reply(200, {
      name: 'pinned',
      'dist-tags': { latest: '1.0.0' },
      versions: {
        '1.0.0': {
          name: 'pinned',
          version: '1.0.0',
          dist: { tarball: `${host}${tarballPath}`, ...dist },
        },
      },
    })
    if (tarball) {
      server.get(tarballPath).reply(200, tarball)
      // pacote retries once after an integrity failure
      server.get(tarballPath).optionally().reply(200, tarball)
    }
    const dir = t.testdir()
    return {
      dir,
      server,
      resolved: `${host}${tarballPath}`,
      opts: { registry: host, cache: path.join(dir, 'cache'), packumentCache: new Map() },
    }
  }

  for (const algorithm of ['sha1', 'sha256', 'sha384']) {
    t.test(`rejects a substitute matching only a stronger registry hash: ${algorithm}`,
      async t => {
        const { dir, opts } = mockRegistry(t,
          { integrity: integrity(substitute, 'sha512') }, substitute)
        const fetcher = new RegistryFetcher('pinned@1.0.0', {
          ...opts,
          integrity: integrity(original, algorithm),
        })
        await t.rejects(fetcher.extract(path.join(dir, 'package')), {
          code: 'EINTEGRITY',
          algorithm,
        })
      })
  }

  t.test('rejects a substitute when registry integrity includes the provided digest',
    async t => {
      const pin = integrity(original, 'sha1')
      const { dir, opts } = mockRegistry(t,
        { integrity: `${pin} ${integrity(substitute, 'sha512')}` }, substitute)
      const fetcher = new RegistryFetcher('pinned@1.0.0', { ...opts, integrity: pin })
      await t.rejects(fetcher.extract(path.join(dir, 'package')), {
        code: 'EINTEGRITY',
        algorithm: 'sha1',
      })
    })

  for (const withResolved of [false, true]) {
    t.test(`rejects a cached substitute, resolved=${withResolved}`, async t => {
      const { server, resolved, opts } = mockRegistry(t,
        { integrity: integrity(substitute, 'sha512') })
      server.get(tarballPath).reply(200, substitute)
      server.get(tarballPath).optionally().times(2).reply(200, substitute)
      // caches the substitute under the registry's sha512
      await new RegistryFetcher('pinned@1.0.0', opts).tarball()

      const fetcher = new RegistryFetcher('pinned@1.0.0', {
        ...opts,
        integrity: integrity(original, 'sha1'),
        ...(withResolved ? { resolved } : {}),
      })
      await t.rejects(fetcher.tarball(), { code: 'EINTEGRITY', algorithm: 'sha1' })
    })
  }

  t.test('rejects registry integrity that conflicts on any shared algorithm', async t => {
    const { opts } = mockRegistry(t, {
      integrity: `${integrity(original, 'sha512')} ${integrity(substitute, 'sha1')}`,
    })
    const fetcher = new RegistryFetcher('pinned@1.0.0', {
      ...opts,
      integrity: `${integrity(original, 'sha512')} ${integrity(original, 'sha1')}`,
    })
    await t.rejects(fetcher.manifest(), {
      code: 'EINTEGRITY',
      message: /when using sha1/,
    })
  })

  t.test('manifests sharing a packument keep their own integrity', async t => {
    const pin = integrity(original, 'sha1')
    const published = integrity(original, 'sha512')
    const { opts } = mockRegistry(t, { integrity: published })
    const pinned = await new RegistryFetcher('pinned@1.0.0', { ...opts, integrity: pin })
      .manifest()
    const unpinned = await new RegistryFetcher('pinned@1.0.0', opts).manifest()
    t.equal(pinned._integrity, pin)
    t.equal(unpinned._integrity, published)
  })

  const compatible = {
    'registry sha512 integrity': ['sha1', { integrity: integrity(original, 'sha512') }],
    'legacy registry shasum': ['sha512', {
      shasum: ssri.fromData(original, { algorithms: ['sha1'] }).hexDigest(),
    }],
  }
  for (const [name, [algorithm, dist]] of Object.entries(compatible)) {
    t.test(`keeps a ${algorithm} integrity with ${name}`, async t => {
      const pin = integrity(original, algorithm)
      const { opts } = mockRegistry(t, dist, original)
      const fetcher = new RegistryFetcher('pinned@1.0.0', { ...opts, integrity: pin })
      const mani = await fetcher.manifest()
      t.equal(mani._integrity, pin, 'manifest integrity is the provided integrity')
      t.match(mani.dist, dist, 'registry integrity is still available in dist')
      const data = await fetcher.tarball()
      t.ok(data.equals(original), 'fetched the expected tarball')
      // the cache adds the sha512 of the verified bytes, but no registry values
      const expected = ssri.parse(pin)
      expected.merge(integrity(original, 'sha512'))
      t.equal(data.integrity, String(expected), 'result integrity')
    })
  }

  t.test('verifies signatures over the integrity the registry published', t => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    })
    const keyid = 'SHA256:pinned-test-key'
    const signedFetcher = (t, { pin, published, signed = published }) => {
      const sig = crypto.createSign('SHA256')
        .update(`pinned@1.0.0:${signed}`)
        .sign(privateKey, 'base64')
      const { opts } = mockRegistry(t, {
        ...(published && { integrity: published }),
        signatures: [{ keyid, sig }],
      })
      return new RegistryFetcher('pinned@1.0.0', {
        ...opts,
        integrity: pin,
        verifySignatures: true,
        [`//${new URL(opts.registry).host}/:_keys`]: [{
          expires: null,
          keyid,
          pemkey: publicKey.export({ type: 'spki', format: 'pem' }),
        }],
      })
    }
    const sha1 = integrity(original, 'sha1')
    const sha512 = integrity(original, 'sha512')

    // the npm registry signs a single sha512, but other registries may sign more
    const accepted = {
      'part of a signed integrity with more algorithms': { pin: sha512, published: `${sha512} ${sha1}` },
      'a weaker algorithm that the registry also signed': { pin: sha1, published: `${sha512} ${sha1}` },
      'signed by a registry without integrity': { pin: sha512, published: null, signed: sha512 },
    }
    for (const [name, options] of Object.entries(accepted)) {
      t.test(`accepts a provided integrity ${name}`, async t => {
        const mani = await signedFetcher(t, options).manifest()
        t.equal(mani._integrity, options.pin, 'manifest integrity is the provided integrity')
        t.ok(mani._signatures, 'signatures were verified')
      })
    }

    // the tarball is only checked against the provided sha1, so a signature
    // over the registry's sha512 does not cover it
    t.test('rejects a provided integrity that the registry did not sign', async t => {
      await t.rejects(signedFetcher(t, { pin: sha1, published: sha512 }).manifest(), {
        code: 'EINTEGRITYSIGNATURE',
        message: /does not include the provided integrity/,
      })
    })

    t.end()
  })

  t.test('verifies attestations against the integrity the tarball is checked with', t => {
    const sha512 = integrity(original, 'sha512')
    const statement = {
      subject: [{
        name: 'pkg:npm/pinned@1.0.0',
        digest: { sha512: ssri.parse(sha512).hexDigest() },
      }],
    }
    const attestedFetcher = (t, pin) => {
      const { server, opts } = mockRegistry(t, {
        integrity: sha512,
        attestations: {
          url: 'https://registry.example.com/-/npm/v1/attestations/pinned@1.0.0',
          provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' },
        },
      })
      server.get('/-/npm/v1/attestations/pinned@1.0.0').reply(200, {
        attestations: [{
          predicateType: 'https://slsa.dev/provenance/v0.2',
          bundle: {
            dsseEnvelope: {
              payload: Buffer.from(JSON.stringify(statement)).toString('base64'),
              payloadType: 'application/vnd.in-toto+json',
              // keyless, so no registry keys are needed
              signatures: [{ keyid: '', sig: 'keyless' }],
            },
          },
        }],
      })
      return new MockedRegistryFetcher('pinned@1.0.0', {
        ...opts,
        integrity: pin,
        verifyAttestations: true,
      })
    }

    t.test('accepts a provided sha512 that matches the attestation', async t => {
      const mani = await attestedFetcher(t, sha512).manifest()
      t.equal(mani._integrity, sha512, 'manifest integrity is the provided integrity')
      t.ok(mani._attestations, 'attestations were verified')
    })

    // attestations cover the sha512, but the tarball is only checked against
    // the provided sha1.  This also failed before, when the values were merged.
    t.test('rejects a provided sha1, which the attestation does not cover', async t => {
      await t.rejects(attestedFetcher(t, integrity(original, 'sha1')).manifest(), {
        code: 'EATTESTATIONSUBJECT',
      })
    })

    t.end()
  })

  t.end()
})

t.test('provide matching integrity, totes ok, includes signature', async t => {
  const f = new RegistryFetcher('@isaacs/namespace-test', {
    registry,
    cache,
    // eslint-disable-next-line max-len
    integrity: 'sha512-5ZYe1LgwHIaag0p9loMwsf5N/wJ4XAuHVNhSO+qulQOXWnyJVuco6IZjo+5u4ZLF/GimdHJcX+QK892ONfOCqQ==',
  })
  const mani = await f.manifest()
  t.match(mani, {
    // eslint-disable-next-line max-len
    _integrity: 'sha512-5ZYe1LgwHIaag0p9loMwsf5N/wJ4XAuHVNhSO+qulQOXWnyJVuco6IZjo+5u4ZLF/GimdHJcX+QK892ONfOCqQ==',
    _signatures: [
      {
        keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
        // eslint-disable-next-line max-len
        sig: 'MEQCIHXwKYe70+xcDOvFhM1etZQFUKEwz9VarppUbp5/Ie1+AiAM7aZcT1a2JR0oF/XwjNb13YEHwiagnDapLgYbklRvtA==',
      },
    ],
  })
})

t.test('verifySignatures valid signature', async t => {
  const f = new RegistryFetcher('@isaacs/namespace-test', {
    registry,
    cache,
    verifySignatures: true,
    [`//localhost:${port}/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })
  const mani = await f.manifest()
  t.ok(mani._signatures)
  t.ok(mani._integrity)
})

t.test('verifySignatures expired key', async t => {
  const f = new RegistryFetcher('@isaacs/namespace-test', {
    registry,
    cache,
    verifySignatures: true,
    [`//localhost:${port}/:_keys`]: [{
      expires: '2010-01-01T00:00:00.000Z',
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })
  return t.rejects(
    f.manifest(),
    {
      code: 'EEXPIREDSIGNATUREKEY',
    }
  )
})

t.test('verifySignatures rotated keys', async t => {
  const f = new RegistryFetcher('@isaacs/namespace-test', {
    registry,
    cache,
    verifySignatures: true,
    [`//localhost:${port}/:_keys`]: [{
      expires: '2020-06-28T18:46:27.981Z', // Expired AFTER publish time: 2019-06-28T18:46:27.981Z
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }, {
      expires: null,
      keyid: 'SHA256:123',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: '123',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\n123\n-----END PUBLIC KEY-----',
    }],
  })
  const mani = await f.manifest()
  t.match(mani, {
    // eslint-disable-next-line max-len
    _integrity: 'sha512-5ZYe1LgwHIaag0p9loMwsf5N/wJ4XAuHVNhSO+qulQOXWnyJVuco6IZjo+5u4ZLF/GimdHJcX+QK892ONfOCqQ==',
    _signatures: [
      {
        keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
        // eslint-disable-next-line max-len
        sig: 'MEQCIHXwKYe70+xcDOvFhM1etZQFUKEwz9VarppUbp5/Ie1+AiAM7aZcT1a2JR0oF/XwjNb13YEHwiagnDapLgYbklRvtA==',
      },
    ],
  })
})

t.test('verifySignatures invalid signature', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/abbrev')
    .reply(200, {
      _id: 'abbrev',
      _rev: 'deadbeef',
      name: 'abbrev',
      'dist-tags': { latest: '1.1.1' },
      versions: {
        '1.1.1': {
          name: 'abbrev',
          version: '1.1.1',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-nne9/IiQ/hzIhY6pdDnbBtz7DjPTKrY00P/zvPSm5pOFkl6xuGrGnXn/VtTNNfNtAfZ9/1RtehkszU9qcTii0Q==',
            shasum: 'f8f2c887ad10bf67f634f005b6987fed3179aac8',
            tarball: 'https://registry.npmjs.org/abbrev/-/abbrev-1.1.1.tgz',
            signatures: [
              {
                keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
                sig: 'nope',
              },
            ],
          },
        },
      },
    })

  const f = new RegistryFetcher('abbrev', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifySignatures: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })
  return t.rejects(
    /abbrev@1\.1\.1 has an invalid registry signature/,
    f.manifest(),
    {
      code: 'EINTEGRITYSIGNATURE',
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      signature: 'nope',
      resolved: 'https://registry.npmjs.org/abbrev/-/abbrev-1.1.1.tgz',
      // eslint-disable-next-line max-len
      integrity: 'sha512-nne9/IiQ/hzIhY6pdDnbBtz7DjPTKrY00P/zvPSm5pOFkl6xuGrGnXn/VtTNNfNtAfZ9/1RtehkszU9qcTii0Q==',
    }
  )
})

// A genuinely signed manifest for @isaacs/namespace-test@1.0.0, used to
// simulate a registry replaying valid signed metadata under another identity.
const signedNamespaceTest = () => ({
  name: '@isaacs/namespace-test',
  version: '1.0.0',
  dist: {
    // eslint-disable-next-line max-len
    integrity: 'sha512-5ZYe1LgwHIaag0p9loMwsf5N/wJ4XAuHVNhSO+qulQOXWnyJVuco6IZjo+5u4ZLF/GimdHJcX+QK892ONfOCqQ==',
    tarball: 'https://registry.npmjs.org/@isaacs/namespace-test/-/namespace-test-1.0.0.tgz',
    signatures: [{
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      // eslint-disable-next-line max-len
      sig: 'MEQCIHXwKYe70+xcDOvFhM1etZQFUKEwz9VarppUbp5/Ie1+AiAM7aZcT1a2JR0oF/XwjNb13YEHwiagnDapLgYbklRvtA==',
    }],
  },
})

const npmjsKeys = {
  [`//registry.npmjs.org/:_keys`]: [{
    expires: null,
    keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
    keytype: 'ecdsa-sha2-nistp256',
    scheme: 'ecdsa-sha2-nistp256',
    // eslint-disable-next-line max-len
    key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
    // eslint-disable-next-line max-len
    pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
  }],
}

const replayPackument = (name, versions, extra = {}) => ({
  name,
  'dist-tags': { latest: Object.keys(versions)[0] },
  versions,
  ...extra,
})

t.test('verifySignatures accepts signed manifest served under its own identity', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/@isaacs%2fnamespace-test')
    .reply(200, replayPackument('@isaacs/namespace-test', { '1.0.0': signedNamespaceTest() }))

  const f = new RegistryFetcher('@isaacs/namespace-test@1.0.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifySignatures: true,
    ...npmjsKeys,
  })
  const mani = await f.manifest()
  t.equal(mani._id, '@isaacs/namespace-test@1.0.0')
  t.same(mani._signatures, signedNamespaceTest().dist.signatures)
})

t.test('verifySignatures rejects signed manifest replayed from another package', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/victim')
    .reply(200, replayPackument('victim', { '1.0.0': signedNamespaceTest() }))

  const f = new RegistryFetcher('victim@1.0.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifySignatures: true,
    ...npmjsKeys,
  })
  return t.rejects(
    f.manifest(),
    {
      code: 'EMANIFESTMISMATCH',
      // eslint-disable-next-line max-len
      message: 'victim registry manifest has mismatched package name: expected victim but got @isaacs/namespace-test@1.0.0',
      expected: 'victim',
      found: '@isaacs/namespace-test@1.0.0',
    }
  )
})

t.test('verifySignatures rejects signed manifest replayed from another version', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/@isaacs%2fnamespace-test')
    .reply(200, replayPackument('@isaacs/namespace-test', { '2.0.0': signedNamespaceTest() }))

  const f = new RegistryFetcher('@isaacs/namespace-test@2.0.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifySignatures: true,
    ...npmjsKeys,
  })
  return t.rejects(
    f.manifest(),
    {
      code: 'EMANIFESTMISMATCH',
      // eslint-disable-next-line max-len
      message: '@isaacs/namespace-test@1.0.0 registry manifest has mismatched version: listed in the packument as 2.0.0',
      expected: ['2.0.0'],
      found: '@isaacs/namespace-test@1.0.0',
    }
  )
})

t.test('verifySignatures rejects a mismatched manifest id', async t => {
  const manifest = signedNamespaceTest()
  manifest._id = 'another-package@1.0.0'
  tnock(t, 'https://registry.npmjs.org')
    .get('/@isaacs%2fnamespace-test')
    .reply(200, replayPackument('@isaacs/namespace-test', { '1.0.0': manifest }))

  const f = new RegistryFetcher('@isaacs/namespace-test@1.0.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifySignatures: true,
    ...npmjsKeys,
  })
  return t.rejects(
    f.manifest(),
    {
      code: 'EMANIFESTMISMATCH',
      // eslint-disable-next-line max-len
      message: '@isaacs/namespace-test@1.0.0 registry manifest has mismatched id: expected @isaacs/namespace-test@1.0.0 but got another-package@1.0.0',
      expected: '@isaacs/namespace-test@1.0.0',
      found: 'another-package@1.0.0',
    }
  )
})

t.test('verifySignatures rejects signed manifest replayed into another version alongside the real one', async t => {
  // the genuine 1.0.0 entry is also present, so only the listing key reveals the replay
  tnock(t, 'https://registry.npmjs.org')
    .get('/@isaacs%2fnamespace-test')
    .reply(200, replayPackument('@isaacs/namespace-test', {
      '2.0.0': signedNamespaceTest(),
      '1.0.0': signedNamespaceTest(),
    }))

  const f = new RegistryFetcher('@isaacs/namespace-test@2.0.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifySignatures: true,
    ...npmjsKeys,
  })
  return t.rejects(f.manifest(), { code: 'EMANIFESTMISMATCH', expected: ['2.0.0'] })
})

t.test('verifySignatures rejects signed manifest replayed into staged versions', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/@isaacs%2fnamespace-test')
    .reply(200, replayPackument('@isaacs/namespace-test', {}, {
      stagedVersions: { versions: { '2.0.0': signedNamespaceTest() } },
    }))

  const f = new RegistryFetcher('@isaacs/namespace-test@2.0.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifySignatures: true,
    includeStaged: true,
    ...npmjsKeys,
  })
  return t.rejects(f.manifest(), { code: 'EMANIFESTMISMATCH', expected: ['2.0.0'] })
})

t.test('verifyAttestations alone enables the manifest identity check', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/victim')
    .reply(200, replayPackument('victim', { '1.0.0': signedNamespaceTest() }))

  const f = new RegistryFetcher('victim', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
  })
  return t.rejects(f.manifest(), { code: 'EMANIFESTMISMATCH' })
})

t.test('manifest identity is not checked without verification', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/victim')
    .reply(200, replayPackument('victim', { '1.0.0': signedNamespaceTest() }))

  const f = new RegistryFetcher('victim@1.0.0', {
    registry: 'https://registry.npmjs.org',
    cache,
  })
  const mani = await f.manifest()
  t.equal(mani._id, '@isaacs/namespace-test@1.0.0', 'existing behavior is preserved')
})

t.test('verifySignatures checks aliases against the real package name', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/@isaacs%2fnamespace-test')
    .reply(200, replayPackument('@isaacs/namespace-test', { '1.0.0': signedNamespaceTest() }))

  // Fetcher.get() hands aliases to RegistryFetcher as their subSpec
  const { subSpec } = npa('myalias@npm:@isaacs/namespace-test@1.0.0')
  const f = new RegistryFetcher(subSpec, {
    registry: 'https://registry.npmjs.org',
    cache,
    verifySignatures: true,
    ...npmjsKeys,
  })
  const mani = await f.manifest()
  t.equal(mani._id, '@isaacs/namespace-test@1.0.0')
  t.ok(mani._signatures)
})

t.test('verifySignatures accepts matching manifest copied by pickManifest', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/@isaacs%2fnamespace-test')
    .reply(200, replayPackument('@isaacs/namespace-test', { '1.0.0': signedNamespaceTest() }, {
      policyRestrictions: { versions: {} },
    }))

  const f = new RegistryFetcher('@isaacs/namespace-test@1.0.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifySignatures: true,
    // makes npm-pick-manifest return a shallow copy of the version entry
    avoid: '1.0.0',
    ...npmjsKeys,
  })
  const mani = await f.manifest()
  t.equal(mani._id, '@isaacs/namespace-test@1.0.0')
  t.ok(mani._shouldAvoid)
  t.ok(mani._signatures)
})

t.test('verifySignatures accepts matching manifest with nothing to verify', async t => {
  const f = new RegistryFetcher('no-tarball', {
    registry,
    cache,
    verifySignatures: true,
  })
  const mani = await f.manifest()
  t.equal(mani._id, 'no-tarball@1.2.3')
})

t.test('verifySignatures no valid key', async t => {
  const f = new RegistryFetcher('@isaacs/namespace-test', {
    registry,
    cache,
    verifySignatures: true,
    [`//localhost:${port}/:_keys`]: [{
      keyid: 'someotherid',
    }],
  })
  return t.rejects(
    f.manifest(),
    /@isaacs\/namespace-test@1\.0\.0 has a registry signature/,
    {
      code: 'EMISSINGSIGNATUREKEY',
    }
  )
})

t.test('verifySignatures no registry keys at all', async t => {
  const f = new RegistryFetcher('@isaacs/namespace-test', {
    registry,
    cache,
    verifySignatures: true,
    [`//localhost:${port}/:_keys`]: null,
  })
  return t.rejects(
    f.manifest(),
    /@isaacs\/namespace-test@1\.0\.0 has a registry signature/,
    {
      code: 'EMISSINGSIGNATUREKEY',
    }
  )
})

t.test('verifyAttestations valid attestations', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/valid-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })

  const mani = await f.manifest()
  t.ok(mani._attestations)
  t.ok(mani._attestationBundles, 'should include fetched attestation bundles')
  t.equal(mani._attestationBundles.length, 2, 'should have two attestation bundles')
  t.equal(mani._attestationBundles[0].predicateType, 'https://slsa.dev/provenance/v0.2')
  t.equal(
    mani._attestationBundles[1].predicateType,
    'https://github.com/npm/attestation/tree/main/specs/publish/v0.1'
  )
  t.ok(mani._attestations.url, 'should preserve original attestation url')
  t.ok(mani._attestations.provenance, 'should preserve original provenance metadata')
  t.ok(mani._integrity)
})

t.test('verifyAttestations with registry path does not duplicate path', async t => {
  const customRegistry = 'https://registry.example.com/custom'

  tnock(t, 'https://registry.example.com')
    .get('/custom/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.example.com/custom/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/valid-attestations.json'),
    'utf8'
  )

  // This should fetch /custom/-/npm/v1/attestations/sigstore@0.4.0
  // NOT /custom/custom/-/npm/v1/attestations/sigstore@0.4.0
  tnock(t, 'https://registry.example.com')
    .get('/custom/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: customRegistry,
    cache,
    verifyAttestations: true,
    [`//registry.example.com/custom:_keys`]: [{
      expires: null,
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })

  const mani = await f.manifest()
  t.ok(mani._attestations)
  t.ok(mani._attestationBundles, 'should include fetched attestation bundles')
  t.equal(mani._attestationBundles.length, 2)
  t.ok(mani._integrity)
})

t.test('verifyAttestations when registry returns no attestations', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(404)

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
  })

  return t.rejects(
    f.manifest(),
    /404 Not Found - GET https:\/\/registry.npmjs.org\/-\/npm\/v1\/attestations\/sigstore@0\.4\.0/,
    {
      code: 'E404',
    }
  )
})

t.test('verifyAttestations when package has no attestations', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
          },
        },
      },
    })

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
  })

  const mani = await f.manifest()
  t.ok(mani._integrity)
})

t.test('disable verifyAttestations when package has attestations', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: false,
  })

  const mani = await f.manifest()
  t.ok(mani._attestations)
  t.notOk(mani._attestationBundles, 'should not include bundles when verification is disabled')
  t.ok(mani._integrity)
})

t.test('verifyAttestations invalid signature', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/invalid-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })

  return t.rejects(
    f.manifest(),
    /sigstore@0\.4\.0 failed to verify attestation: artifact signature verification failed/,
    {
      code: 'EATTESTATIONVERIFY',
    }
  )
})

t.test('verifyAttestations publish attestation for unknown public key', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/valid-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:JXkT/aBM9baLZ7dpjJLQhJrj3Ru5s/OSXoZzZsPUyhg',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEztMhKw7mGA6DV6Cc510h10d/KFISm3fIue5AoZiKjh+noDv0bxxzr780F/tkqqw80+hSnJXKj7DuUyRD0IZH3A==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEztMhKw7mGA6DV6Cc510h10d/KFISm3fIue5AoZiKjh+noDv0bxxzr780F/tkqqw80+hSnJXKj7DuUyRD0IZH3A==\n-----END PUBLIC KEY-----',
    }],
  })

  return t.rejects(
    f.manifest(),
    // eslint-disable-next-line max-len
    /sigstore@0\.4\.0 has attestations but no corresponding public key\(s\) can be found/,
    {
      code: 'EMISSINGSIGNATUREKEY',
    }
  )
})

t.test('verifyAttestations no attestation with keyid', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/no-keyid-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })

  // Keyless attestations (no keyid) should not require registry keys
  const mani = await f.manifest()
  t.ok(mani._attestations)
  t.ok(mani._attestationBundles, 'should include bundles for keyless attestations')
  t.ok(mani._integrity)
})

t.test('verifyAttestations keyless without registry keys', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/no-keyid-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  // Keyless (Sigstore/Fulcio) attestations embed the signing certificate
  // in the bundle and should verify without any registry keys at all
  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
  })

  const mani = await f.manifest()
  t.ok(mani._attestations)
  t.ok(mani._attestationBundles, 'should include bundles for keyless attestations without registry keys')
  t.ok(mani._integrity)
})

t.test('verifyAttestations valid attestations', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/mismatched-keyid-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })

  return t.rejects(
    f.manifest(),
    // eslint-disable-next-line max-len
    /sigstore@0\.4\.0 has attestations with keyid: JXkT\/aBM9baLZ7dpjJLQhJrj3Ru5s\/OSXoZzZsPUyhg but no corresponding public key can be found/,
    {
      code: 'EMISSINGSIGNATUREKEY',
    }
  )
})

t.test('verifyAttestations no matching registry keys', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/valid-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:JXkT/aBM9baLZ7dpjJLQhJrj3Ru5s/OSXoZzZsPUyhg',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEztMhKw7mGA6DV6Cc510h10d/KFISm3fIue5AoZiKjh+noDv0bxxzr780F/tkqqw80+hSnJXKj7DuUyRD0IZH3A==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEztMhKw7mGA6DV6Cc510h10d/KFISm3fIue5AoZiKjh+noDv0bxxzr780F/tkqqw80+hSnJXKj7DuUyRD0IZH3A==\n-----END PUBLIC KEY-----',
    }],
  })

  return t.rejects(
    f.manifest(),
    // eslint-disable-next-line max-len
    /sigstore@0\.4\.0 has attestations but no corresponding public key\(s\) can be found/,
    {
      code: 'EMISSINGSIGNATUREKEY',
    }
  )
})

t.test('verifyAttestations no valid key', async t => {
  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/valid-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: '2010-01-01T00:00:00.000Z',
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })

  return t.rejects(
    f.manifest(),
    // eslint-disable-next-line max-len
    /sigstore@0\.4\.0 has attestations with keyid: SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA but the corresponding public key has expired 2010-01-01T00:00:00\.000Z/,
    {
      code: 'EEXPIREDSIGNATUREKEY',
    }
  )
})

t.test('verifyAttestations rotated key', async t => {
  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/valid-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: '2023-04-01T00:00:00.000Z', // Rotated AFTER integratedTime 2023-01-11T17:31:54.000Z
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })

  const mani = await f.manifest()
  t.ok(mani._attestations)
  t.ok(mani._attestationBundles, 'should include bundles with rotated key')
  t.ok(mani._integrity)
})

t.test('verifyAttestations no registry keys at all', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/valid-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
  })

  return t.rejects(
    f.manifest(),
    // eslint-disable-next-line max-len
    /sigstore@0\.4\.0 has attestations but no corresponding public key\(s\) can be found/,
    {
      code: 'EMISSINGSIGNATUREKEY',
    }
  )
})

t.test('verifyAttestations fetching without version', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/valid-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })

  return t.rejects(
    f.manifest(),
    // eslint-disable-next-line max-len
    /sigstore@0\.4\.0 package name and version \(PURL\): sigstore@\* doesn't match what was signed: pkg:npm\/sigstore@0\.4\.0/,
    {
      code: 'EMISSINGSIGNATUREKEY',
    }
  )
})

t.test('verifyAttestations mismatched subject name', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/mismatched-subject-name-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })

  return t.rejects(
    f.manifest(),
    // eslint-disable-next-line max-len
    /sigstore@0\.4\.0 package name and version \(PURL\): pkg:npm\/sigstore@0\.4\.0 doesn't match what was signed: pkg:npm\/sigstore@1\.4\.0/,
    {
      code: 'EATTESTATIONSUBJECT',
    }
  )
})

t.test('verifyAttestations mismatched subject sha512 digest', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/mismatched-subject-digest-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })

  return t.rejects(
    f.manifest(),
    // eslint-disable-next-line max-len
    /sigstore@0\.4\.0 package integrity \(hex digest\): 282c0c5fa936d264321643581b65d3de5c0af6ed4fdfac12f5851115df39cc25cfaf0ad22d908487bfef30114d61c25746206d1834be4f8fd1659178f77cc004 doesn't match what was signed: 123c0c5fa936d264321643581b65d3de5c0af6ed4fdfac12f5851115df39cc25cfaf0ad22d908487bfef30114d61c25746206d1834be4f8fd1659178f77cc004/,
    {
      code: 'EATTESTATIONSUBJECT',
    }
  )
})

t.test('verifyAttestations bundle payload that does not match the tlog entry', async t => {
  tnock(t, 'https://registry.npmjs.org')
    .get('/sigstore')
    .reply(200, {
      _id: 'sigstore',
      _rev: 'deadbeef',
      name: 'sigstore',
      'dist-tags': { latest: '0.4.0' },
      versions: {
        '0.4.0': {
          name: 'sigstore',
          version: '0.4.0',
          dist: {
            // eslint-disable-next-line max-len
            integrity: 'sha512-KCwMX6k20mQyFkNYG2XT3lwK9u1P36wS9YURFd85zCXPrwrSLZCEh7/vMBFNYcJXRiBtGDS+T4/RZZF493zABA==',
            // eslint-disable-next-line max-len
            attestations: { url: 'https://registry.npmjs.org/-/npm/v1/attestations/sigstore@0.4.0', provenance: { predicateType: 'https://slsa.dev/provenance/v0.2' } },
          },
        },
      },
    })

  const fixture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'sigstore/unsupported-attestations.json'),
    'utf8'
  )

  tnock(t, 'https://registry.npmjs.org')
    .get('/-/npm/v1/attestations/sigstore@0.4.0')
    .reply(200, JSON.parse(fixture))

  const f = new MockedRegistryFetcher('sigstore@0.4.0', {
    registry: 'https://registry.npmjs.org',
    cache,
    verifyAttestations: true,
    [`//registry.npmjs.org/:_keys`]: [{
      expires: null,
      keyid: 'SHA256:jl3bwswu80PjjokCgh0o2w5c2U4LhQAE57gj9cz1kzA',
      keytype: 'ecdsa-sha2-nistp256',
      scheme: 'ecdsa-sha2-nistp256',
      // eslint-disable-next-line max-len
      key: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==',
      // eslint-disable-next-line max-len
      pemkey: '-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1Olb3zMAFFxXKHiIkQO5cJ3Yhl5i6UPp+IhuteBJbuHcA5UogKo0EWtlWwW6KSaKoTNEYL7JlCQiVnkhBktUgg==\n-----END PUBLIC KEY-----',
    }],
  })

  return t.rejects(
    f.manifest(),
    // eslint-disable-next-line max-len
    /sigstore@0\.4\.0 failed to verify attestation: bundle content and tlog entry do not match/,
    {
      code: 'EATTESTATIONVERIFY',
    }
  )
})

t.test('404 fails with E404', t => {
  const f = new RegistryFetcher('thing-is-not-here', { registry, cache })
  return t.rejects(f.resolve(), { code: 'E404' }).then(() =>
    t.equal(f.fullMetadata, true, 'tried again with got full metadata'))
})

t.test('respect default tag', async t => {
  const taggedPackument = JSON.stringify({
    _id: 'abbrev',
    _rev: 'lkjadflkjasdf',
    name: 'abbrev',
    'dist-tags': { latest: '1.1.1', stable: '1.1.0' },
    versions: {
      '1.1.0': {
        name: 'abbrev',
        version: '1.1.0',
        dist: {
          tarball: 'https://registry.npmjs.org/abbrev/-/abbrev-1.1.0.tgz',
        },
      },
      '1.1.1': {
        name: 'abbrev',
        version: '1.1.1',
        dist: {
          tarball: 'https://registry.npmjs.org/abbrev/-/abbrev-1.1.1.tgz',
        },
      },
    },
  })
  tnock(t, 'https://registry.github.com')
    .get('/abbrev')
    .reply(200, taggedPackument)

  const f = new RegistryFetcher('abbrev', {
    registry: 'https://registry.github.com',
    cache,
    defaultTag: 'stable',
  })
  t.equal(await f.resolve(), 'https://registry.npmjs.org/abbrev/-/abbrev-1.1.0.tgz')
})

t.test('fail resolution if no dist.tarball', t => {
  const f = new RegistryFetcher('no-tarball', { registry, cache })
  return t.rejects(f.resolve(), {
    message: 'Invalid package manifest: no `dist.tarball` field',
    package: 'no-tarball',
  })
})

t.test('a manifest that lacks integrity', async t => {
  const packumentCache = new Map()
  const f = new RegistryFetcher('no-integrity', { registry, cache, packumentCache })
  const mani = await f.manifest()
  t.notOk(mani._integrity, 'should have no integrity')
  const result = await f.extract(me + '/no-integrity')
  t.same(result, {
    resolved: `${registry}no-integrity/-/no-integrity-1.2.3.tgz`,
    // eslint-disable-next-line max-len
    integrity: 'sha512-nne9/IiQ/hzIhY6pdDnbBtz7DjPTKrY00P/zvPSm5pOFkl6xuGrGnXn/VtTNNfNtAfZ9/1RtehkszU9qcTii0Q==',
    from: 'no-integrity@*',
  }, 'calculated integrity anyway')
  // load a second one, but get the cached copy
  const f2 = new RegistryFetcher('no-integrity', { registry, cache, packumentCache })
  t.equal(await f.packument(), await f2.packument(), 'serve cached packument')
})

t.test('packument that has been cached', async t => {
  const packumentUrl = `${registry}asdf`
  const packument = {
    cached: 'packument',
    name: 'asdf',
    versions: {
      '1.2.3': {
        name: 'asdf',
        version: '1.2.3',
        dist: {
          tarball: `${registry}/asdf/-/asdf-1.2.3.tgz`,
          // eslint-disable-next-line max-len
          integrity: 'sha512-nne9/IiQ/hzIhY6pdDnbBtz7DjPTKrY00P/zvPSm5pOFkl6xuGrGnXn/VtTNNfNtAfZ9/1RtehkszU9qcTii0Q==',
        },
      },
    },
  }
  const packumentCache = new Map([[`corgi:${packumentUrl}`, packument]])
  const f = new RegistryFetcher('asdf@1.2', { registry, cache, packumentCache })
  t.equal(await f.packument(), packument, 'got cached packument')
})

t.test('corgi packument is not cached as full packument', async t => {
  const packumentUrl = `${registry}underscore`
  const packument = {
    name: 'underscore',
    versions: {
      '1.5.1': {
        cached: true,
        name: 'underscore',
        version: '1.5.1',
      },
    },
  }
  const packumentCache = new Map([[`corgi:${packumentUrl}`, packument]])
  const f = new RegistryFetcher('underscore', {
    packumentCache,
    registry,
    cache,
    fullMetadata: true,
  })
  t.not(await f.packument(), packument, 'did not get cached packument')
  t.ok(packumentCache.has(`full:${packumentUrl}`), 'full packument is also now cached')
})

t.test('packument that falls back to fullMetadata', t => {
  const http = require('http')
  const packument = {
    name: 'no-tarball',
    'dist-tags': { latest: '1.2.3' },
    versions: {
      '1.2.3': {
        name: 'no-tarball',
        version: '1.2.3',
      },
    },
  }

  let sent404 = false
  const server = http.createServer((req, res) => {
    res.setHeader('connection', 'close')
    if (req.headers.accept.includes('application/vnd.npm.install-v1+json')) {
      sent404 = true
      res.statusCode = 404
      return res.end(JSON.stringify({ error: 'corgi not found, try again' }))
    }
    res.end(JSON.stringify(packument))
  })

  const packumentCache = new Map()
  server.listen(port + 1000, async () => {
    const f = new RegistryFetcher('no-tarball', {
      registry: `http://localhost:${port + 1000}`,
      cache,
      packumentCache,
    })
    const paku = await f.packument()
    t.match(paku, packument, 'got packument (eventually)')
    t.equal(sent404, true, 'sent a 404 for the missing corgi doc')
    server.close()
    t.end()
  })
})

t.test('option replaceRegistryHost', rhTest => {
  const { join, resolve } = require('path')

  const abbrev = resolve(__dirname, 'fixtures/abbrev-1.1.1.tgz')
  const abbrevTGZ = fs.readFileSync(abbrev)

  const abbrevPackument = JSON.stringify({
    _id: 'abbrev',
    _rev: 'lkjadflkjasdf',
    name: 'abbrev',
    'dist-tags': { latest: '1.1.1' },
    versions: {
      '1.1.1': {
        name: 'abbrev',
        version: '1.1.1',
        dist: {
          tarball: 'https://registry.npmjs.org/abbrev/-/abbrev-1.1.1.tgz',
        },
        _test: true,
      },
    },
  })

  rhTest.test('host should not be replaced', async ct => {
    const testdir = t.testdir()
    tnock(ct, 'https://registry.github.com')
      .get('/abbrev')
      .reply(200, abbrevPackument)

    tnock(ct, 'https://registry.npmjs.org')
      .get('/abbrev/-/abbrev-1.1.1.tgz')
      .reply(200, abbrevTGZ)

    const fetcher = new RegistryFetcher('abbrev', {
      registry: 'https://registry.github.com',
      cache: join(testdir, 'cache'),
      fullReadJson: true,
      replaceRegistryHost: 'never',
    })
    ct.equal(fetcher.replaceRegistryHost, 'never')
    const manifest = await fetcher.manifest()
    ct.equal(manifest.dist.tarball, 'https://registry.npmjs.org/abbrev/-/abbrev-1.1.1.tgz')
    const tarball = await fetcher.tarball()
    ct.equal(manifest._test, true, 'Underscores are preserved')
    ct.match(tarball, abbrevTGZ)
  })

  rhTest.test('host should be replaced', async ct => {
    const testdir = t.testdir()
    tnock(ct, 'https://registry.github.com')
      .get('/abbrev')
      .reply(200, abbrevPackument)
      .get('/abbrev/-/abbrev-1.1.1.tgz')
      .reply(200, abbrevTGZ)

    const fetcher = new RegistryFetcher('abbrev', {
      registry: 'https://registry.github.com',
      cache: join(testdir, 'cache'),
      fullReadJson: true,
    })
    ct.equal(fetcher.replaceRegistryHost, 'registry.npmjs.org')
    const manifest = await fetcher.manifest()
    ct.equal(manifest.dist.tarball, 'https://registry.npmjs.org/abbrev/-/abbrev-1.1.1.tgz')
    const tarball = await fetcher.tarball()
    ct.match(tarball, abbrevTGZ)
  })

  rhTest.test('host should be replaced if set to npmjs', async ct => {
    const testdir = t.testdir()
    tnock(ct, 'https://registry.github.com')
      .get('/abbrev')
      .reply(200, abbrevPackument)
      .get('/abbrev/-/abbrev-1.1.1.tgz')
      .reply(200, abbrevTGZ)

    const fetcher = new RegistryFetcher('abbrev', {
      registry: 'https://registry.github.com',
      cache: join(testdir, 'cache'),
      fullReadJson: true,
      replaceRegistryHost: 'npmjs',
    })
    ct.equal(fetcher.replaceRegistryHost, 'registry.npmjs.org')
    const manifest = await fetcher.manifest()
    ct.equal(manifest.dist.tarball, 'https://registry.npmjs.org/abbrev/-/abbrev-1.1.1.tgz')
    const tarball = await fetcher.tarball()
    ct.match(tarball, abbrevTGZ)
  })

  rhTest.end()
})

t.test('packument contentLength from registry', async t => {
  const f = new RegistryFetcher('underscore', { registry, cache })
  const p = await f.packument()
  t.equal(p._contentLength, undefined, 'content length is undefined from registry requests')
})
