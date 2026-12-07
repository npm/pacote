const { resolve, join } = require('node:path')
const { lstat } = require('node:fs/promises')
const { Readable } = require('node:stream')
const packlist = require('npm-packlist')
const runScript = require('@npmcli/run-script')
const tar = require('tar')
const { Minipass } = require('minipass')
const PackageJson = require('@npmcli/package-json')
const Fetcher = require('./fetcher.js')
const FileFetcher = require('./file.js')
const _ = require('./util/protected.js')
const tarCreateOptions = require('./util/tar-create-options.js')

class DirFetcher extends Fetcher {
  constructor (spec, opts) {
    super(spec, opts)
    // just the fully resolved filename
    this.resolved = this.spec.fetchSpec

    this.tree = opts.tree || null
    this.Arborist = opts.Arborist || null
  }

  // exposes tarCreateOptions as public API
  static tarCreateOptions (manifest) {
    return tarCreateOptions(manifest)
  }

  get types () {
    return ['directory']
  }

  #prepareDir () {
    return this.manifest().then(mani => {
      if (!mani.scripts || !mani.scripts.prepare) {
        return
      }
      if (this.opts.ignoreScripts) {
        return
      }

      // we *only* run prepare.
      // pre/post-pack is run by the npm CLI for publish and pack,
      // but this function is *also* run when installing git deps
      const stdio = this.opts.foregroundScripts ? 'inherit' : 'pipe'

      return runScript({
        // this || undefined is because runScript will be unhappy with the default null value
        scriptShell: this.opts.scriptShell || undefined,
        pkg: mani,
        event: 'prepare',
        path: this.resolved,
        stdio,
        env: {
          npm_package_resolved: this.resolved,
          npm_package_integrity: this.integrity,
          npm_package_json: resolve(this.resolved, 'package.json'),
        },
      })
    })
  }

  [_.tarballFromResolved] () {
    if (!this.tree && !this.Arborist) {
      throw new Error('DirFetcher requires either a tree or an Arborist constructor to pack')
    }

    const stream = new Minipass()
    stream.resolved = this.resolved
    stream.integrity = this.integrity

    const { prefix, workspaces, globalIgnoreFile } = this.opts

    // run the prepare script, get the list of files, and tar it up
    // pipe to the stream, and proxy errors the chain.
    this.#prepareDir()
      .then(async () => {
        if (!this.tree) {
          const arb = new this.Arborist({
            path: this.resolved,
            ignoreExtension: this.opts.ignoreExtension,
          })
          this.tree = await arb.loadActual()
        }
        return packlist(this.tree, { path: this.resolved, prefix, workspaces, globalIgnoreFile })
      })
      .then(async files => {
        const options = tarCreateOptions(this.package)
        // tar returns a web stream
        const source = Readable.fromWeb(tar.create(options, await this.#tarFiles(files)))
        return source.on('error', er => stream.emit('error', er)).pipe(stream)
      })
      .catch(er => stream.emit('error', er))
    return stream
  }

  // The files to pack.
  // When the packed package.json declares patchedDependencies, pack a stripped copy instead, so project-local patches never ship.
  // Non-patched packs are unchanged.
  async #tarFiles (files) {
    // read package.json from disk after prepare so the strip reflects the actually-packed manifest.
    const pkgJson = await PackageJson.load(this.resolved)
    if (!('patchedDependencies' in pkgJson.content)) {
      return files
    }

    // serialize the package.json minus patchedDependencies, preserving its indent and newline.
    // JSON.stringify ignores the indent and newline symbols @npmcli/package-json attaches to content.
    delete pkgJson.content.patchedDependencies
    const { content } = pkgJson
    const indent = content[Symbol.for('indent')]
    const newline = content[Symbol.for('newline')]
    const stripped = Buffer.from(`${JSON.stringify(content, null, indent)}\n`.replace(/\n/g, newline))

    // an entry from memory, with the mode and time of the file on disk.
    // tar sets the time and the other fields from the options, as for the files it reads.
    const stat = await lstat(join(this.resolved, 'package.json'))
    const entry = new tar.WriteEntry({
      path: 'package.json',
      type: 'File',
      mode: stat.mode,
      mtime: stat.mtime,
      size: stripped.length,
    }, stripped)
    return files.map(f => f === 'package.json' ? entry : f)
  }

  manifest () {
    if (this.package) {
      return Promise.resolve(this.package)
    }

    return this[_.readPackageJson](this.resolved)
      .then(mani => this.package = {
        ...mani,
        _integrity: this.integrity && String(this.integrity),
        _resolved: this.resolved,
        _from: this.from,
      })
  }

  packument () {
    return FileFetcher.prototype.packument.apply(this)
  }
}
module.exports = DirFetcher
