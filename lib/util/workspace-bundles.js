const { lstat } = require('node:fs/promises')
const { dirname, join, relative, resolve, sep } = require('node:path')

const portable = path => path.split(sep).join('/')

const workspacePackTree = async (tree, Arborist, { path, prefix, workspaces }, ignoreExtension) => {
  const selected = prefix && path !== prefix && workspaces?.includes(path)
  if (!selected || !tree.package.bundleDependencies?.length) {
    return null
  }
  const installed = await new Arborist({ path: prefix, ignoreExtension }).loadActual()
  const workspace = installed.inventory.get(portable(relative(prefix, path)))
  if (!workspace || workspace.path !== path) {
    return null
  }

  // Packlist treats a non-root node as a bundled dependency. Keep the package
  // being packed as its root while resolving edges from the workspace install.
  return {
    path,
    installRoot: prefix,
    package: tree.package,
    workspaces: tree.workspaces,
    isProjectRoot: true,
    edgesOut: workspace.edgesOut,
  }
}

const bundleLocations = tree => {
  const sourceLocations = new Map([[tree.path, ['']]])
  const placements = new Map()
  const root = { archive: '', target: tree, source: tree.path, parent: null }
  const queue = [root]
  for (const placement of queue) {
    const { target, parent } = placement
    const { bundleDependencies, dependencies, optionalDependencies } = target.package
    const names = parent
      ? Object.keys({ ...dependencies, ...optionalDependencies })
      : bundleDependencies
    for (const name of names) {
      const edge = target.edgesOut.get(name)
      if (!edge?.to || edge.peer || edge.dev) {
        continue
      }

      const source = edge.to.path
      const dependencyPath = join('node_modules', name)
      let visible
      for (let scope = placement; scope && !visible; scope = scope.parent) {
        visible = placements.get(join(scope.archive, dependencyPath))
      }
      if (visible?.source === source) {
        continue
      }

      // Retain one shared copy of a top-level install. A closer installation of
      // a different version reserves that name even when it is not bundled.
      const workspaceEdge = tree.edgesOut.get(name)
      const reserved = workspaceEdge && !workspaceEdge.dev && workspaceEdge.to?.path !== source
      const shared = !visible && !reserved && (source === resolve(tree.path, dependencyPath) ||
        source === resolve(tree.installRoot, dependencyPath))
      const archiveParent = shared ? root : placement
      const archive = join(archiveParent.archive, dependencyPath)
      for (let scope = archiveParent; scope; scope = scope.parent) {
        /* istanbul ignore if -- a resolved cycle reuses the visible instance above */
        if (scope.source === source) {
          throw new Error(`Cannot preserve workspace bundle resolution for ${name}`)
        }
      }
      const next = { archive, target: edge.to.target, source, parent: archiveParent }
      placements.set(archive, next)
      queue.push(next)
      const locations = sourceLocations.get(source) || []
      locations.push(archive)
      sourceLocations.set(source, locations)
    }
  }
  return sourceLocations
}

const addArchivePaths = (sources, locations, source) => {
  for (let dir = dirname(source); ; dir = dirname(dir)) {
    const destinations = locations.get(dir)
    if (destinations) {
      for (const destination of destinations) {
        sources.set(portable(join(destination, relative(dir, source))), source)
      }
      return
    }
    /* istanbul ignore if -- packlist only returns files of the root and selected bundles */
    if (dir === dirname(dir)) {
      throw new Error('Could not locate the source package for a workspace bundle file')
    }
  }
}

const workspaceArchive = async (tree, files) => {
  if (!tree || !files.some(file => file.startsWith('../'))) {
    return { files }
  }

  const locations = bundleLocations(tree)
  const sources = new Map()
  for (const file of files) {
    addArchivePaths(sources, locations, resolve(tree.path, file))
  }
  const relocated = new Map([...sources].filter(([path, source]) =>
    resolve(tree.path, path) !== source))
  // Tar stats the entry before its write callback. Supply the source's stat
  // under the package-relative destination, then open the original file.
  const statCache = new Map(await Promise.all([...relocated].map(async ([path, source]) => [
    portable(resolve(tree.path, path)),
    await lstat(source),
  ])))
  return { files: [...sources.keys()], relocated, statCache }
}

module.exports = { workspacePackTree, workspaceArchive }
