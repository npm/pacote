const t = require('tap')
const tarCreateOptions = require('../../lib/util/tar-create-options.js')

const simpleOpts = tarCreateOptions({ _resolved: '/home/foo' })
t.match(
  simpleOpts,
  {
    cwd: '/home/foo',
    prefix: 'package/',
    portable: true,
    gzip: {
      level: 9,
    },
    mtime: new Date('1985-10-26T08:15:00.000Z'),
  },
  'should return standard options'
)

t.ok(simpleOpts.filter('foo', {}), 'should not filter anything')

const plainEntry = { path: 'index.js', mode: 0o644 }
simpleOpts.onWriteEntry(plainEntry)
t.equal(plainEntry.mode, 0o644, 'should not change a file without bins')

const optsWithBins = tarCreateOptions({
  bin: { a: 'index.js' },
  _resolved: '/foo',
})

// the filter is for callers that pack with tar 7
const stat = { mode: 0o644 }
const filterRes = optsWithBins.filter('index.js', stat)
t.equal(stat.mode, 0o755, 'should return an executable stat')
t.equal(filterRes, true, 'should not filter out files')

const binEntry = { path: 'index.js', mode: 0o644 }
optsWithBins.onWriteEntry(binEntry)
t.equal(binEntry.mode, 0o755, 'should make a bin executable')

const otherEntry = { path: 'other.js', mode: 0o644 }
optsWithBins.onWriteEntry(otherEntry)
t.equal(otherEntry.mode, 0o644, 'should not change a file that is not a bin')

t.test('makes bins executable when stats are bigint, as on windows', async t => {
  const tar = require('tar')
  const dir = t.testdir({ 'index.js': 'x' })
  const opts = tarCreateOptions({ bin: { a: 'index.js' }, _resolved: dir })
  const entries = []
  await tar.list({
    input: tar.create({ ...opts, bigint: true }, ['index.js']),
    onReadEntry: e => entries.push(e),
  })
  t.equal(entries[0].mode & 0o777, 0o755)
})
