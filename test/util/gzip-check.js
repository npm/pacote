const t = require('tap')
const zlib = require('node:zlib')
const GzipCheck = require('../../lib/util/gzip-check.js')

const data = zlib.gzipSync(require('node:crypto').randomBytes(2000))

const check = (chunks) => {
  const c = new GzipCheck()
  for (const chunk of chunks) {
    c.write(chunk)
  }
  return c.end()
}

t.test('reads gzip data in chunks of one byte', t =>
  t.resolves(check([...data].map(b => Buffer.from([b])))))

t.test('rejects gzip data with no trailer', t =>
  t.rejects(check([data.subarray(0, -8)]), { code: 'Z_BUF_ERROR' }))

t.test('rejects gzip data that is not valid', async t => {
  const bad = Buffer.from(data)
  bad.fill(0xff, 10, 30)
  await t.rejects(check([bad.subarray(0, 40), bad.subarray(40)]), { code: 'Z_DATA_ERROR' })
})

t.test('rejects when the error happened before the end', async t => {
  const bad = Buffer.from(data)
  bad.fill(0xff, 10, 30)
  const c = new GzipCheck()
  c.write(bad)
  await new Promise(r => setTimeout(r, 10))
  c.write(Buffer.from('more'))
  await t.rejects(c.end(), { code: 'Z_DATA_ERROR' })
})

t.test('does not check data that is not gzip', t =>
  t.resolves(check([Buffer.from('not gzip')])))

t.test('does not check less than two bytes', t =>
  t.resolves(check([Buffer.from([0x1f])])))

t.test('does not check no data', t =>
  t.resolves(check([])))

t.test('reads data that is not gzip after the gzip data, in another chunk', async t => {
  // gunzip ends by itself at such data, before end() is called
  const c = new GzipCheck()
  c.write(data)
  c.write(Buffer.alloc(1024))
  await new Promise(r => setTimeout(r, 10))
  c.write(Buffer.alloc(1024))
  await t.resolves(c.end())
})
