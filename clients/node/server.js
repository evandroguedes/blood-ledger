// For the tests: a real server on a directory of its own.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Client } from './index.js'

const run = promisify(execFile)
export const PROGRAM = process.env.TIGER_BLOOD ?? new URL('../../tiger-blood', import.meta.url).pathname

/** Starts a server on `directory` and answers once it listens. */
export async function serve(directory, port = 0) {
  const server = spawn(PROGRAM, ['serve', directory, '--listen', `127.0.0.1:${port}`, '--cache', '128'], { stdio: ['ignore', 'ignore', 'pipe'] })
  const gone = new Promise((resolve) => server.on('exit', (code, signal) => resolve(signal ?? code)))
  let said = ''
  for await (const chunk of server.stderr) {
    said += chunk
    const match = said.match(/listening on 127\.0\.0\.1:(\d+)/)
    if (match) return { port: Number(match[1]), stop: (signal) => (server.kill(signal), gone) }
  }
  throw new Error(`the server did not start: ${said}`)
}

/** A port that is free right now. */
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

/**
 * Makes a cluster of `count` servers under `directory` and starts it. `start(i)` starts server
 * `i` (again) and `stop(i, signal)` stops it. `options` are more options for `serve`, and
 * `said[i]` is all that server `i` has written.
 */
export async function serveCluster(directory, count = 3, options = []) {
  const ports = []
  for (let i = 0; i < count; i++) ports.push(await freePort())
  const addresses = ports.map((port) => `127.0.0.1:${port}`)
  const running = new Array(count).fill(null)
  const said = new Array(count).fill('')
  const directories = running.map((_, i) => join(directory, `server-${i}`))
  for (let i = 0; i < count; i++) {
    execFileSync(PROGRAM, ['format', join(directory, `server-${i}`), '--replica', String(i), '--replicas', String(count)])
  }
  // A server that was added later knows the others from the cluster itself.
  const start = async (i) => {
    const others = i < count ? ['--cluster', addresses.slice(0, count).join(',')] : []
    const server = spawn(PROGRAM, ['serve', join(directory, `server-${i}`), ...others, '--cache', '128', '--election-timeout', '300', ...options], { stdio: ['ignore', 'ignore', 'pipe'] })
    const gone = new Promise((resolve) => server.on('exit', (code, signal) => resolve(signal ?? code)))
    running[i] = { stop: (signal) => (server.kill(signal), gone) }
    let here = ''
    await new Promise((resolve, reject) => {
      server.stderr.on('data', (chunk) => {
        said[i] += chunk
        here += chunk
        if (here.includes('listening on')) resolve()
      })
      server.stderr.on('end', () => reject(new Error(`server ${i} did not start: ${here}`)))
    })
  }
  const stop = async (i, signal = 'SIGKILL') => {
    const server = running[i]
    running[i] = null
    return server?.stop(signal)
  }
  /** Adds a server to the running cluster, and starts it. */
  const add = async (known = addresses) => {
    const i = addresses.length
    addresses.push(`127.0.0.1:${await freePort()}`)
    directories.push(join(directory, `server-${i}`))
    running.push(null)
    said.push('')
    const out = await run(PROGRAM, ['join', directories[i], '--cluster', known.join(','), '--address', addresses[i]])
    if (!out.stdout.includes(`is now server ${i} of the cluster`)) throw new Error(out.stdout)
    await start(i)
    return i
  }
  await Promise.all(running.map((_, i) => start(i)))
  return { addresses, start, stop, add, said, directories }
}

export async function withCluster(run, count = 3, options = []) {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-'))
  const cluster = await serveCluster(directory, count, options)
  const client = new Client(cluster.addresses)
  try {
    await run(client, cluster)
  } finally {
    client.close()
    await Promise.all(cluster.addresses.map((_, i) => cluster.stop(i)))
    await rm(directory, { recursive: true })
  }
}

export async function withServer(run) {
  const directory = join(await mkdtemp(join(tmpdir(), 'ledger-')), 'bank')
  const server = await serve(directory)
  const client = new Client(`127.0.0.1:${server.port}`)
  try {
    await run(client, server, directory)
  } finally {
    client.close()
    await server.stop('SIGKILL')
    await rm(join(directory, '..'), { recursive: true })
  }
}

/** Starts the web API for the ledger at `address`, and answers once it listens. */
export async function serveWeb(address, options = []) {
  const all = options.includes('--listen') ? options : ['--listen', '127.0.0.1:0', ...options]
  const web = spawn(PROGRAM, ['web', address, ...all], { stdio: ['ignore', 'ignore', 'pipe'] })
  const gone = new Promise((resolve) => web.on('exit', (code, signal) => resolve(signal ?? code)))
  let said = ''
  const port = await new Promise((resolve, reject) => {
    web.stderr.on('data', (chunk) => {
      said += chunk
      const match = said.match(/are at http:\/\/[^/]*:(\d+)\//)
      if (match) resolve(Number(match[1]))
    })
    web.stderr.on('end', () => reject(new Error(`the web API did not start: ${said}`)))
  })
  return { port, url: `http://127.0.0.1:${port}`, said: () => said, stop: (signal) => (web.kill(signal), gone) }
}
