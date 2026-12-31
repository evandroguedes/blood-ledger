// For the tests: a real server on a directory of its own.
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from './index.js'

export const PROGRAM = process.env.BLOOD_LEDGER ?? new URL('../../blood-ledger', import.meta.url).pathname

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
 * `i` (again) and `stop(i, signal)` stops it.
 */
export async function serveCluster(directory, count = 3) {
  const ports = []
  for (let i = 0; i < count; i++) ports.push(await freePort())
  const addresses = ports.map((port) => `127.0.0.1:${port}`)
  const running = new Array(count).fill(null)
  for (let i = 0; i < count; i++) {
    execFileSync(PROGRAM, ['format', join(directory, `server-${i}`), '--replica', String(i), '--replicas', String(count)])
  }
  const start = async (i) => {
    const server = spawn(PROGRAM, ['serve', join(directory, `server-${i}`), '--cluster', addresses.join(','), '--cache', '128', '--election-timeout', '300'], { stdio: ['ignore', 'ignore', 'pipe'] })
    const gone = new Promise((resolve) => server.on('exit', (code, signal) => resolve(signal ?? code)))
    running[i] = { stop: (signal) => (server.kill(signal), gone) }
    let said = ''
    for await (const chunk of server.stderr) {
      said += chunk
      if (said.includes('listening on')) {
        // Let it go on talking without anyone listening.
        server.stderr.resume()
        return
      }
    }
    throw new Error(`server ${i} did not start: ${said}`)
  }
  const stop = async (i, signal = 'SIGKILL') => {
    const server = running[i]
    running[i] = null
    return server?.stop(signal)
  }
  await Promise.all(running.map((_, i) => start(i)))
  return { addresses, start, stop, directories: running.map((_, i) => join(directory, `server-${i}`)) }
}

export async function withCluster(run, count = 3) {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-'))
  const cluster = await serveCluster(directory, count)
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
