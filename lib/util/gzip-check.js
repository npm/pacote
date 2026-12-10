const zlib = require('node:zlib')

// tar stops reading a gzip tarball at the end of the archive, so it does
// not check the gzip trailer.  This reads all of a gzip stream, and
// discards the output, so that a truncated or corrupted tarball is an
// error even when there is no integrity to check it against.
// Data that is not gzip is not checked.
class GzipCheck {
  #head = Buffer.alloc(0)
  #gunzip = null
  #error = null
  #ended = false
  #done = null

  write (chunk) {
    if (this.#head) {
      this.#head = Buffer.concat([this.#head, chunk])
      if (this.#head.length < 2) {
        return
      }
      if (this.#head[0] === 0x1f && this.#head[1] === 0x8b) {
        const gunzip = this.#gunzip = zlib.createGunzip()
        // gunzip ends by itself when data that is not gzip follows the gzip
        // stream, so listen for the end from the start
        this.#done = new Promise((resolve, reject) => {
          gunzip.on('end', () => {
            this.#ended = true
            resolve()
          })
          gunzip.on('error', er => {
            // as tar marks errors of its gzip stream
            er.recoverable = false
            er.tarCode = 'TAR_ABORT'
            this.#error = er
            reject(er)
          })
        })
        // the result is used in end()
        this.#done.catch(() => {})
        gunzip.resume()
        chunk = this.#head
      }
      this.#head = null
    }
    if (this.#gunzip && !this.#ended && !this.#error) {
      this.#gunzip.write(chunk)
    }
  }

  end () {
    if (!this.#gunzip) {
      return Promise.resolve()
    }
    if (!this.#ended && !this.#error) {
      this.#gunzip.end()
    }
    return this.#done
  }
}

module.exports = GzipCheck
