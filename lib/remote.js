const { format } = require('node:url')
const fetch = require('npm-registry-fetch')
const cacache = require('cacache')
const { Minipass } = require('minipass')
const Fetcher = require('./fetcher.js')
const FileFetcher = require('./file.js')
const _ = require('./util/protected.js')
const pacoteVersion = require('../package.json').version

class RemoteFetcher extends Fetcher {
  constructor (spec, opts) {
    super(spec, opts)
    this.resolved = this.spec.fetchSpec
    const resolvedURL = new URL(this.resolved)
    if (this.replaceRegistryHost !== 'never'
      && (this.replaceRegistryHost === 'always'
      || this.replaceRegistryHost === resolvedURL.host)) {
      this.resolved = new URL(resolvedURL.pathname, this.registry).href
    }

    // nam is a fermented pork sausage that is good to eat
    const nameat = this.spec.name ? `${this.spec.name}@` : ''
    this.pkgid = opts.pkgid ? opts.pkgid : `remote:${nameat}${this.resolved}`
  }

  // Don't need to cache tarball fetches in pacote, because make-fetch-happen
  // will write into cacache anyway.
  get [_.cacheFetches] () {
    return false
  }

  [_.tarballFromResolved] () {
    const stream = new Minipass()
    stream.hasIntegrityEmitter = true
    const controller = new AbortController()
    let cancelled = false
    let cancelResponse
    stream[_.cancelStream] = () => {
      cancelled = true
      controller.abort()
      return cancelResponse?.()
    }
    const signal = this.#signal(controller, stream)

    const fetchOpts = {
      ...this.opts,
      signal,
      headers: this.#headers(),
      spec: this.spec,
      integrity: this.integrity,
      algorithms: [this.pickIntegrityAlgorithm()],
    }

    fetch(this.resolved, fetchOpts).then(res => {
      cancelResponse = () => this.#cancelResponse(res, stream)
      if (cancelled) {
        return cancelResponse()
      }
      res.body.on('error',
        /* istanbul ignore next - exceedingly rare and hard to simulate */
        er => stream.emit('error', er)
      )

      res.body.on('integrity', i => {
        if (cancelled) {
          return
        }
        this.integrity = i
        stream.emit('integrity', i)
      })

      return res.body.pipe(stream)
    }).catch(er => stream.emit('error', er))

    return stream
  }

  // The signal of the request: aborted by a cancellation, or by the caller.
  #signal (controller, stream) {
    const signal = this.opts.signal
    if (!signal) {
      return controller.signal
    }
    if (signal instanceof AbortSignal) {
      return AbortSignal.any([signal, controller.signal])
    }
    // minipass-fetch accepts a signal of another implementation, which
    // AbortSignal.any() does not
    const abort = () => controller.abort(signal.reason)
    if (signal.aborted) {
      abort()
    } else {
      signal.addEventListener('abort', abort, { once: true })
      const remove = () => signal.removeEventListener('abort', abort)
      stream.once('end', remove)
      stream.once('error', remove)
    }
    return controller.signal
  }

  // make-fetch-happen writes a response that it stores into its cache while
  // the body is read.  Destroying the body would leave that write waiting,
  // with its temp file open, so end the body instead.  cacache then rejects
  // data that does not match a known integrity, and removes the temp file.
  async #cancelResponse (res, stream) {
    const cache = this.opts.cache
    const status = res.headers.get('x-local-cache-status')
    if (!cache || (status !== 'miss' && status !== 'updated')) {
      res.body.destroy()
      return
    }
    let partial
    res.body.on('integrity', i => partial = i)
    // make-fetch-happen reports the errors of the request and of the cache
    // write as errors of the body, and then ends it
    res.body.on('error', () => {})
    const written = new Promise(resolve => res.body.on('end', resolve))
    res.body.unpipe(stream)
    res.body.resume()
    res.body.end()
    await written
    if (partial) {
      // without an integrity to check, the partial data was stored.  Remove
      // the entry like make-fetch-happen does, which reads past a deletion.
      const key = `make-fetch-happen:request-cache:${format(new URL(res.url), {
        auth: false,
        fragment: false,
        search: true,
        unicode: false,
      })}`
      await Promise.allSettled([
        cacache.rm.entry(cache, key, { removeFully: true }),
        cacache.rm.content(cache, partial),
      ])
    }
  }

  #headers () {
    return {
      // npm will override this, but ensure that we always send *something*
      'user-agent': this.opts.userAgent ||
        `pacote/${pacoteVersion} node/${process.version}`,
      ...(this.opts.headers || {}),
      'pacote-version': pacoteVersion,
      'pacote-req-type': 'tarball',
      'pacote-pkg-id': this.pkgid,
      ...(this.integrity ? { 'pacote-integrity': String(this.integrity) }
      : {}),
      ...(this.opts.headers || {}),
    }
  }

  get types () {
    return ['remote']
  }

  // getting a packument and/or manifest is the same as with a file: spec.
  // unpack the tarball stream, and then read from the package.json file.
  packument () {
    return FileFetcher.prototype.packument.apply(this)
  }

  manifest () {
    return FileFetcher.prototype.manifest.apply(this)
  }
}
module.exports = RemoteFetcher
