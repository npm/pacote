// The temp files, entries, content and open files of a cache, to check that a
// failed fetch leaves nothing behind.
const fs = require('node:fs')
const { resolve } = require('node:path')
const cacache = require('cacache')

const files = (dir, sub) => fs.existsSync(resolve(dir, sub))
  ? fs.readdirSync(resolve(dir, sub), { recursive: true })
    .filter(f => fs.statSync(resolve(dir, sub, f)).isFile())
  : []

// the open files are only listed where /proc is available
const openFiles = dir => {
  /* istanbul ignore next - platform dependent */
  if (!fs.existsSync('/proc/self/fd')) {
    return []
  }
  return fs.readdirSync('/proc/self/fd').map(fd => {
    try {
      return fs.readlinkSync(`/proc/self/fd/${fd}`)
    } catch {
      /* istanbul ignore next - the descriptor of the readdir */
      return ''
    }
  }).filter(link => link.startsWith(dir))
}

const state = async dir => ({
  tmp: files(dir, 'tmp'),
  entries: Object.keys(await cacache.ls(dir)),
  content: files(dir, 'content-v2'),
  fds: openFiles(dir),
})

// A cache write left behind creates its temp file after the fetch fails, and
// cacache closes the temp file of a rejected write after it rejects, so wait
// a little, and for the open files to close.
module.exports = async dir => {
  await new Promise(done => setTimeout(done, 200))
  let current = await state(dir)
  for (let i = 0; i < 100 && current.fds.length; i++) {
    await new Promise(done => setTimeout(done, 20))
    current = await state(dir)
  }
  return current
}

// a tarball inside a second gzip layer, too large to read in one chunk
module.exports.doubleGzip = async () => {
  const tar = require('tar')
  const { Readable } = require('node:stream')
  const archive = Buffer.concat(await Readable.fromWeb(tar.create({ gzip: true }, [
    new tar.WriteEntry({ path: 'package/package.json' }, '{"name":"x","version":"1.0.0"}'),
    new tar.WriteEntry({ path: 'package/random' }, require('node:crypto').randomBytes(1 << 21)),
  ])).toArray())
  return require('node:zlib').gzipSync(archive)
}
