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

const entry = { path: 'foo', mode: 0o644 }
simpleOpts.onWriteEntry(entry)
t.equal(entry.mode, 0o644, 'should not change the mode of a file that is not a bin')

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
