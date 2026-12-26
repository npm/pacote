// This is the base class that the other fetcher types in lib
// all descend from.
// It handles the unpacking and retry logic that is shared among
// all of the other Fetcher types.

const { basename, dirname, join } = require('node:path')
const { rm, mkdir, readdir } = require('node:fs/promises')
const { Readable, Transform } = require('node:stream')
const { Gunzip } = require('node:zlib')
const PackageJson = require('@npmcli/package-json')
const cacache = require('cacache')
const fsm = require('fs-minipass')
const getContents = require('@npmcli/installed-package-contents')
const npa = require('npm-package-arg')
const { promiseRetry } = require('@gar/promise-retry')
const ssri = require('ssri')
const tar = require('tar')
const { Minipass } = require('minipass')
const { log } = require('proc-log')
const _ = require('./util/protected.js')
const cacheDir = require('./util/cache-dir.js')
const isPackageBin = require('./util/is-package-bin.js')
const removeTrailingSlashes = require('./util/trailing-slashes.js')

const destroyStream = stream => {
  if (stream && typeof stream.destroy === 'function' && !stream.destroyed) {
    stream.destroy()
  }
}

const cancelStream = stream => {
  const cancelled = stream[_.cancelStream]?.()
  destroyStream(stream)
  return cancelled
}

const maxDecompressionRatio = 1000

// The entries of a folder, and of its node_modules, which can hold the
// installed dependencies of the package.
const listEntries = async (dir, rel = '') => {
  const entries = []
  for (const dirent of await readdir(join(dir, rel), { withFileTypes: true })) {
    const entry = join(rel, dirent.name)
    entries.push(entry)
    const deps = entry === 'node_modules' ||
      (rel === 'node_modules' && dirent.name.startsWith('@'))
    if (deps && dirent.isDirectory()) {
      entries.push(...await listEntries(dir, entry))
    }
  }
  return entries
}

class TarGunzip extends Gunzip {
  compressed = 0

  _transform (chunk, encoding, cb) {
    this.compressed += chunk.length
    return super._transform(chunk, encoding, cb)
  }
}

const gzipMagic = Buffer.from([0x1f, 0x8b])
const zstdMagic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

// tar 8 detects gzip and zstd in its input, so it would decompress a second
// layer inside gzip that tar 7 treated as an invalid tar header.
class TarInput extends Transform {
  // set before the data decompressed from gzip
  gunzipped = false
  #head = Buffer.alloc(0)

  _transform (chunk, encoding, cb) {
    if (this.#head === null) {
      return cb(null, chunk)
    }
    const data = this.#head.length ? Buffer.concat([this.#head, chunk]) : chunk
    if (data.length < zstdMagic.length) {
      this.#head = data
      return cb()
    }
    if (data.subarray(0, 2).equals(gzipMagic) ||
      (this.gunzipped && data.subarray(0, 4).equals(zstdMagic))) {
      const er = Object.assign(new Error('TAR_BAD_ARCHIVE: Unrecognized archive format'), {
        code: 'TAR_BAD_ARCHIVE',
      })
      return cb(er)
    }
    this.#head = null
    cb(null, data)
  }

  _flush (cb) {
    if (this.#head?.length) {
      this.push(this.#head)
    }
    cb()
  }
}

// Pacote is only concerned with the package.json contents
const packageJsonPrepare = (p) => PackageJson.prepare(p).then(pkg => pkg.content)
const packageJsonNormalize = (p) => PackageJson.normalize(p).then(pkg => pkg.content)

class FetcherBase {
  constructor (spec, opts) {
    if (!opts || typeof opts !== 'object') {
      throw new TypeError('options object is required')
    }
    this.spec = npa(spec, opts.where)

    this.allowGitIgnore = !!opts.allowGitIgnore

    // a bit redundant because presumably the caller already knows this,
    // but it makes it easier to not have to keep track of the requested
    // spec when we're dispatching thousands of these at once, and normalizing
    // is nice.  saveSpec is preferred if set, because it turns stuff like
    // x/y#committish into github:x/y#committish.  use name@rawSpec for
    // registry deps so that we turn xyz and xyz@ -> xyz@
    this.from = this.spec.registry
      ? `${this.spec.name}@${this.spec.rawSpec}` : this.spec.saveSpec

    this.#assertType()
    // clone the opts object so that others aren't upset when we mutate it
    // by adding/modifying the integrity value.
    this.opts = { ...opts }

    this.cache = opts.cache || cacheDir().cacache
    this.tufCache = opts.tufCache || cacheDir().tufcache
    this.resolved = opts.resolved || null

    // default to caching/verifying with sha512, that's what we usually have
    // need to change this default, or start overriding it, when sha512
    // is no longer strong enough.
    this.defaultIntegrityAlgorithm = opts.defaultIntegrityAlgorithm || 'sha512'

    if (typeof opts.integrity === 'string') {
      this.opts.integrity = ssri.parse(opts.integrity)
    }

    this.package = null
    this.type = this.constructor.name
    this.fmode = opts.fmode || 0o666
    this.dmode = opts.dmode || 0o777
    // we don't need a default umask, because we don't chmod files coming
    // out of package tarballs.  they're forced to have a mode that is
    // valid, regardless of what's in the tarball entry, and then we let
    // the process's umask setting do its job.  but if configured, we do
    // respect it.
    this.umask = opts.umask || 0

    this.preferOnline = !!opts.preferOnline
    this.preferOffline = !!opts.preferOffline
    this.offline = !!opts.offline

    this.before = opts.before
    this.fullMetadata = this.before ? true : !!opts.fullMetadata
    this.fullReadJson = !!opts.fullReadJson
    this[_.readPackageJson] = this.fullReadJson
      ? packageJsonPrepare
      : packageJsonNormalize

    // rrh is a registry hostname or 'never' or 'always'
    // defaults to registry.npmjs.org
    this.replaceRegistryHost = (!opts.replaceRegistryHost || opts.replaceRegistryHost === 'npmjs') ?
      'registry.npmjs.org' : opts.replaceRegistryHost

    this.defaultTag = opts.defaultTag || 'latest'
    this.registry = removeTrailingSlashes(opts.registry || 'https://registry.npmjs.org')

    // command to run 'prepare' scripts on directories and git dirs
    // To use pacote with yarn, for example, set npmBin to 'yarn'
    // and npmCliConfig with yarn's equivalents.
    this.npmBin = opts.npmBin || 'npm'

    // command to install deps for preparing
    this.npmInstallCmd = opts.npmInstallCmd || ['install', '--force']

    // XXX fill more of this in based on what we know from this.opts
    // we explicitly DO NOT fill in --tag, though, since we are often
    // going to be packing in the context of a publish, which may set
    // a dist-tag, but certainly wants to keep defaulting to latest.
    this.npmCliConfig = opts.npmCliConfig || [
      `--cache=${dirname(this.cache)}`,
      `--prefer-offline=${!!this.preferOffline}`,
      `--prefer-online=${!!this.preferOnline}`,
      `--offline=${!!this.offline}`,
      ...(this.before ? [`--before=${this.before.toISOString()}`] : []),
      '--no-progress',
      '--no-save',
      '--no-audit',
      // override any omit settings from the environment
      '--include=dev',
      '--include=peer',
      '--include=optional',
      // we need the actual things, not just the lockfile
      '--no-package-lock-only',
      '--no-dry-run',
      // override npm_config_global from the parent process: this inner
      // `npm install` is preparing deps inside a tmp git clone, and it
      // must reify into that clone's cwd, never the outer global prefix.
      '--global=false',
    ]
  }

  get integrity () {
    return this.opts.integrity || null
  }

  set integrity (i) {
    if (!i) {
      return
    }

    i = ssri.parse(i)
    const current = this.opts.integrity

    // do not ever update an existing hash value, but do
    // merge in NEW algos and hashes that we don't already have.
    if (current) {
      current.merge(i)
    } else {
      this.opts.integrity = i
    }
  }

  get notImplementedError () {
    return new Error('not implemented in this fetcher type: ' + this.type)
  }

  // override in child classes
  // Returns a Promise that resolves to this.resolved string value
  resolve () {
    return this.resolved ? Promise.resolve(this.resolved)
      : Promise.reject(this.notImplementedError)
  }

  packument () {
    return Promise.reject(this.notImplementedError)
  }

  // override in child class
  // returns a manifest containing:
  // - name
  // - version
  // - _resolved
  // - _integrity
  // - plus whatever else was in there (corgi, full metadata, or pj file)
  manifest () {
    return Promise.reject(this.notImplementedError)
  }

  // private, should be overridden.
  // Note that they should *not* calculate or check integrity or cache,
  // but *just*  return the raw tarball data stream.
  [_.tarballFromResolved] () {
    throw this.notImplementedError
  }

  // public, should not be overridden
  tarball () {
    return this.tarballStream(stream => stream.concat().then(data => {
      data.integrity = this.integrity && String(this.integrity)
      data.resolved = this.resolved
      data.from = this.from
      return data
    }))
  }

  // private
  // Note: cacache will raise a EINTEGRITY error if the integrity doesn't match
  #tarballFromCache () {
    const startTime = Date.now()
    const stream = cacache.get.stream.byDigest(this.cache, this.integrity, this.opts)
    const elapsedTime = Date.now() - startTime
    // cache is good, so log it as a hit in particular since there was no fetch logged
    log.http(
      'cache',
      `${this.spec} ${elapsedTime}ms (cache hit)`
    )
    return stream
  }

  get [_.cacheFetches] () {
    return true
  }

  #istream (stream) {
    // if not caching this, just return it
    if (!this.opts.cache || !this[_.cacheFetches]) {
      // instead of creating a new integrity stream, we only piggyback on the
      // provided stream's events
      if (stream.hasIntegrityEmitter) {
        stream.on('integrity', i => this.integrity = i)
        return stream
      }

      const istream = ssri.integrityStream(this.opts)
      istream.on('integrity', i => this.integrity = i)
      istream[_.cancelStream] = () => cancelStream(stream)
      stream.on('error', err => istream.emit('error', err))
      return stream.pipe(istream)
    }

    // we have to return a stream that gets ALL the data, and proxies errors,
    // but then pipe from the original tarball stream into the cache as well.
    // To do this without losing any data, and since the cacache put stream
    // is not a passthrough, we have to pipe from the original stream into
    // the cache AFTER we pipe into the middleStream.  Since the cache stream
    // has an asynchronous flush to write its contents to disk, we need to
    // defer the middleStream end until the cache stream ends.
    const middleStream = new Minipass()
    stream.on('error', err => middleStream.emit('error', err))
    stream.pipe(middleStream, { end: false })
    const key = `pacote:tarball:${this.from}`
    const cstream = cacache.put.stream(this.opts.cache, key, this.opts)
    let cancelled = false
    const onIntegrity = i => this.integrity = i
    cstream.on('integrity', onIntegrity)
    cstream.on('error', err => {
      if (!cancelled) {
        stream.emit('error', err)
      }
    })
    stream.pipe(cstream)
    // errors of the cache write are reported by the 'error' listener
    const cacheWrite = cstream.promise().catch(() => {})
    middleStream[_.cancelStream] = async () => {
      cancelled = true
      cstream.removeListener('integrity', onIntegrity)
      let partial
      cstream.once('integrity', i => partial = i)
      stream.unpipe(cstream)
      const closed = cancelStream(stream)
      // Destroying the cache stream would leave cacache's temp file open, so
      // end it instead.  cacache then rejects data that does not match a
      // known integrity, and removes the temp file.
      cstream.end()
      await Promise.all([closed, cacheWrite])
      if (partial) {
        // without an integrity to check, cacache stored the partial data
        await Promise.allSettled([
          cacache.rm.entry(this.opts.cache, key, this.opts),
          cacache.rm.content(this.opts.cache, partial, this.opts),
        ])
      }
    }

    // eslint-disable-next-line promise/catch-or-return
    cacheWrite.then(() => middleStream.end())
    return middleStream
  }

  pickIntegrityAlgorithm () {
    return this.integrity ? this.integrity.pickAlgorithm(this.opts)
      : this.defaultIntegrityAlgorithm
  }

  // TODO: check error class, once those are rolled out to our deps
  isDataCorruptionError (er) {
    return er.code === 'EINTEGRITY' || er.code === 'Z_DATA_ERROR'
  }

  // override the types getter
  get types () {
    return false
  }

  #assertType () {
    if (this.types && !this.types.includes(this.spec.type)) {
      throw new TypeError(`Wrong spec type (${
        this.spec.type
      }) for ${
        this.constructor.name
      }. Supported types: ${this.types.join(', ')}`)
    }
  }

  // We allow ENOENTs from cacache, but not anywhere else.
  // An ENOENT trying to read a tgz file, for example, is Right Out.
  isRetriableError (er) {
    // TODO: check error class, once those are rolled out to our deps
    return this.isDataCorruptionError(er) ||
      er.code === 'ENOENT' ||
      er.code === 'EISDIR'
  }

  // Mostly internal, but has some uses
  // Pass in a function which returns a promise
  // Function will be called 1 or more times with streams that may fail.
  // Retries:
  // Function MUST handle errors on the stream by rejecting the promise,
  // so that retry logic can pick it up and either retry or fail whatever
  // promise it was making (ie, failing extraction, etc.)
  //
  // The return value of this method is a Promise that resolves the same
  // as whatever the streamHandler resolves to.
  //
  // This should never be overridden by child classes, but it is public.
  tarballStream (streamHandler) {
    // Only short-circuit via cache if we have everything else we'll need,
    // and the user has not expressed a preference for checking online.

    const fromCache = (
      !this.preferOnline &&
      this.integrity &&
      this.resolved
    ) ? streamHandler(this.#tarballFromCache()).catch(er => {
        if (this.isDataCorruptionError(er)) {
          log.warn('tarball', `cached data for ${
          this.spec
        } (${this.integrity}) seems to be corrupted. Refreshing cache.`)
          return this.cleanupCached().then(() => {
            throw er
          })
        } else {
          throw er
        }
      }) : null

    const fromResolved = er => {
      if (er) {
        if (!this.isRetriableError(er)) {
          throw er
        }
        log.silly('tarball', `no local data for ${
          this.spec
        }. Extracting by manifest.`)
      }
      return this.resolve().then(() => {
        const expectedIntegrity = this.integrity && ssri.parse(String(this.integrity))
        return promiseRetry(tryAgain =>
          streamHandler(this.#istream(this[_.tarballFromResolved]()))
            .catch(streamErr => {
              // Most likely data integrity.  A cache ENOENT error is unlikely
              // here, since we're definitely not reading from the cache, but it
              // IS possible that the fetch subsystem accessed the cache, and the
              // entry got blown away or something.  Try one more time to be sure.
              if (this.isRetriableError(streamErr)) {
                log.warn('tarball', `tarball data for ${
                  this.spec
                } (${this.integrity}) seems to be corrupted. Trying again.`)
                return this.cleanupCached().then(() => {
                  if (expectedIntegrity) {
                    this.opts.integrity = expectedIntegrity
                  } else {
                    delete this.opts.integrity
                  }
                  return tryAgain(streamErr)
                })
              }
              throw streamErr
            }), { retries: 1, minTimeout: 0, maxTimeout: 0 })
      })
    }

    return fromCache ? fromCache.catch(fromResolved) : fromResolved()
  }

  cleanupCached () {
    return cacache.rm.content(this.cache, this.integrity, this.opts)
  }

  #empty (path) {
    return getContents({ path, depth: 1 }).then(contents => Promise.all(
      contents.map(entry => rm(entry, { recursive: true, force: true }))))
  }

  async #mkdir (dest) {
    await this.#empty(dest)
    return await mkdir(dest, { recursive: true })
  }

  // extraction is always the same.  the only difference is where
  // the tarball comes from.
  async extract (dest) {
    await this.#mkdir(dest)
    const kept = new Set(await listEntries(dest))
    return this.tarballStream(async tarball => {
      try {
        return await this.#extract(dest, tarball)
      } catch (er) {
        // A retry may receive different bytes, so remove what the failed
        // attempt added.  Its package.json is not verified, so do not use it
        // to find the files.
        if (this.isRetriableError(er)) {
          for (const entry of await listEntries(dest)) {
            if (!kept.has(entry)) {
              await rm(join(dest, entry), { recursive: true, force: true })
            }
          }
        }
        throw er
      }
    })
  }

  #toFile (dest) {
    return this.tarballStream(str => new Promise((res, rej) => {
      const writer = new fsm.WriteStream(dest)
      str.on('error', er => writer.emit('error', er))
      writer.on('error', er => rej(er))
      writer.on('close', () => res({
        integrity: this.integrity && String(this.integrity),
        resolved: this.resolved,
        from: this.from,
      }))
      str.pipe(writer)
    }))
  }

  // don't use this.#mkdir because we don't want to rimraf anything
  async tarballFile (dest) {
    const dir = dirname(dest)
    await mkdir(dir, { recursive: true })
    return this.#toFile(dest)
  }

  // Stream gzip through one decoder before tar parses it. This checks the gzip
  // trailer and preserves the single-decompression behavior of tar 7.
  async #extract (dest, tarball) {
    let sourceError
    let reported = false
    const report = er => {
      if (er !== sourceError && !reported) {
        reported = true
        log.warn('tar', er.message)
        log.silly('tar', er)
      }
      throw er
    }
    const tarInput = new TarInput()
    const input = new Minipass()
    // errors of the tarball are reported by `ended`
    input.on('error', () => {})
    let failInput
    const ended = new Promise((resolve, reject) => {
      tarball.on('end', resolve)
      tarball.on('error', er => {
        sourceError = er
        input.emit('error', er)
        reject(er)
      })
    })
    const decodedEnd = new Promise((resolve, reject) => {
      input.once('end', resolve)
      failInput = er => {
        input.emit('error', er)
        reject(er)
      }
    })
    tarInput.on('error', failInput)
    const decode = async function * () {
      const source = tarball[Symbol.asyncIterator]()
      const firstChunks = []
      let head = Buffer.alloc(0)
      while (head.length < 2) {
        const next = await source.next()
        if (next.done) {
          break
        }
        firstChunks.push(next.value)
        head = Buffer.concat([head, next.value.subarray(0, 2 - head.length)])
      }
      const gzip = head[0] === 0x1f && head[1] === 0x8b
      const chunks = async function * () {
        yield * firstChunks
        while (true) {
          const next = await source.next()
          if (next.done) {
            return
          }
          yield next.value
        }
      }
      if (!gzip) {
        yield * chunks()
        return
      }
      tarInput.gunzipped = true
      const compressed = Readable.from(chunks())
      const unzip = new TarGunzip()
      compressed.on('error', er => unzip.destroy(er))
      compressed.pipe(unzip)
      try {
        let decompressed = 0
        for await (const chunk of unzip) {
          decompressed += chunk.length
          const ratio = decompressed / unzip.compressed
          if (ratio > maxDecompressionRatio) {
            throw Object.assign(
              new Error(`max decompression ratio exceeded: ${ratio.toFixed(2)} > ${maxDecompressionRatio}`),
              { code: 'TAR_ABORT', tarCode: 'TAR_ABORT' }
            )
          }
          yield chunk
        }
        // Gunzip can reach EOF at zero padding before the source ends.
        compressed.unpipe(unzip)
        const remaining = compressed[Symbol.asyncIterator]()
        while (!(await remaining.next()).done) {
          // Keep hashing the original bytes without feeding more data to Gunzip.
        }
      } catch (er) {
        // tar 7 reported the errors of its gzip decoder like this
        if (/^Z_/.test(er.code)) {
          er.message = `zlib: ${er.message}`
          Object.assign(er, { tarCode: 'TAR_ABORT', recoverable: false, cwd: dest })
        }
        throw er
      } finally {
        destroyStream(compressed)
        destroyStream(unzip)
      }
    }
    const decoded = Readable.from(decode())
    // The source error is already reported directly by the tarball listener.
    /* istanbul ignore next - the same source error is not emitted twice */
    decoded.on('error', er => {
      if (er !== sourceError) {
        failInput(er)
      }
    })
    decoded.pipe(tarInput).pipe(input)
    let tearingDown = false
    const extracted = tar.extract({ ...this.#tarxOptions({ cwd: dest }), input })
      .catch(er => {
        // tar fails when the teardown ends its input, so report only the
        // error that caused the teardown
        if (tearingDown) {
          throw er
        }
        return report(er)
      })
    // Read the rest with an iterator of its own.  When tar stops while one
    // of its reads waits, that read pauses the input at the next chunk, so
    // the input cannot be resumed with resume().
    const drain = async () => {
      const chunks = input[Symbol.asyncIterator]()
      while (!(await chunks.next()).done) {
        // reading the chunks is enough
      }
    }
    try {
      await Promise.all([extracted.then(drain), ended, decodedEnd])
    } catch (er) {
      tearingDown = true
      const cancelled = cancelStream(tarball)
      destroyStream(decoded)
      tarInput.unpipe(input)
      destroyStream(tarInput)
      input.end()
      await Promise.allSettled([extracted, cancelled])
      report(er)
    }
    return {
      resolved: this.resolved,
      integrity: this.integrity && String(this.integrity),
      from: this.from,
    }
  }

  // always ensure that entries are at least as permissive as our configured
  // dmode/fmode, but never more permissive than the umask allows.
  #entryMode (path, mode, type) {
    const m = /Directory|GNUDumpDir/.test(type) ? this.dmode
      : /File$/.test(type) ? this.fmode
      : /* istanbul ignore next - should never happen in a pkg */ 0

    // make sure package bins are executable
    const exe = isPackageBin(this.package, path) ? 0o111 : 0
    // always ensure that files are read/writable by the owner
    return ((mode | m) & ~this.umask) | exe | 0o600
  }

  #tarxOptions ({ cwd }) {
    const sawIgnores = new Set()
    return {
      cwd,
      noMtime: true,
      filter: (name, entry) => {
        if (/Link$/.test(entry.type)) {
          return false
        }
        entry.mode = this.#entryMode(entry.path, entry.mode, entry.type)
        // this replicates the npm pack behavior where .gitignore files
        // are treated like .npmignore files, but only if a .npmignore
        // file is not present.
        if (/File$/.test(entry.type)) {
          const base = basename(entry.path)
          if (base === '.npmignore') {
            sawIgnores.add(entry.path)
          } else if (base === '.gitignore' && !this.allowGitIgnore) {
            // rename, but only if there's not already a .npmignore
            const ni = entry.path.replace(/\.gitignore$/, '.npmignore')
            if (sawIgnores.has(ni)) {
              return false
            }
            entry.path = ni
          }
          return true
        }
      },
      strip: 1,
      onwarn: (tarCode, msg, data) => {
        // A file size limit can leave a truncated entry even with a valid tarball.
        if (tarCode === 'TAR_ENTRY_ERROR' && data.code === 'EFBIG') {
          throw data
        }
        log.warn('tar', tarCode, msg)
        log.silly('tar', tarCode, msg, data)
      },
      umask: this.umask,
      // always ignore ownership info from tarball metadata
      preserveOwner: false,
    }
  }
}

module.exports = FetcherBase

// Child classes
const GitFetcher = require('./git.js')
const RegistryFetcher = require('./registry.js')
const FileFetcher = require('./file.js')
const DirFetcher = require('./dir.js')
const RemoteFetcher = require('./remote.js')

// possible values for allow: 'all', 'root', 'none'
const canUse = ({ allow = 'all', isRoot = false, allowType, spec }) => {
  if (allow === 'all') {
    return true
  }
  if (allow !== 'none' && isRoot) {
    return true
  }
  throw Object.assign(
    new Error(`Fetching${allow === 'root' ? ' non-root' : ''} packages of type "${allowType}" have been disabled`),
    {
      code: `EALLOW${allowType.toUpperCase()}`,
      package: spec.toString(),
    }
  )
}

// Get an appropriate fetcher object from a spec and options
FetcherBase.get = (rawSpec, opts = {}) => {
  const spec = npa(rawSpec, opts.where)
  switch (spec.type) {
    case 'git':
      canUse({ allow: opts.allowGit, isRoot: opts._isRoot, allowType: 'git', spec })
      return new GitFetcher(spec, opts)

    case 'remote':
      canUse({ allow: opts.allowRemote, isRoot: opts._isRoot, allowType: 'remote', spec })
      return new RemoteFetcher(spec, opts)

    case 'version':
    case 'range':
    case 'tag':
    case 'alias':
      canUse({ allow: opts.allowRegistry, isRoot: opts._isRoot, allowType: 'registry', spec })
      return new RegistryFetcher(spec.subSpec || spec, opts)

    case 'file':
      canUse({ allow: opts.allowFile, isRoot: opts._isRoot, allowType: 'file', spec })
      return new FileFetcher(spec, opts)

    case 'directory':
      canUse({ allow: opts.allowDirectory, isRoot: opts._isRoot, allowType: 'directory', spec })
      return new DirFetcher(spec, opts)

    default:
      throw new TypeError('Unknown spec type: ' + spec.type)
  }
}
