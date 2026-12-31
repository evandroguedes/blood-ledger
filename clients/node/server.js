// For the tests: a real server on a directory of its own.
import { spawn } from 'node:child_process'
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
