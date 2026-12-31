// Runs a real server, and kills it. Build the server first:
//   blood build blood_ledger.main -o blood-ledger
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, LedgerError, POST_ALL, id } from './index.js'

const PROGRAM = process.env.BLOOD_LEDGER ?? new URL('../../blood-ledger', import.meta.url).pathname

/** Starts a server on `directory` and answers once it listens. */
async function serve(directory, port = 0) {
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

async function withServer(run) {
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

const ACCOUNTS = [
  { id: 1, ledger: 840, code: 1 },
  { id: 2, ledger: 840, code: 2, flags: { debitsMustNotExceedCredits: true }, userData64: 77n },
]
const deposit = (amount) => ({ id: id(), debitAccountId: 1, creditAccountId: 2, amount, ledger: 840, code: 1 })

test('money moves, is held, posted and listed', async () => {
  await withServer(async (client, server) => {
    assert.deepEqual((await client.createAccounts(ACCOUNTS)).map((r) => r.status), ['Created', 'Created'])
    const paid = deposit(5000)
    const [created] = await client.createTransfers([paid])
    assert.equal(created.status, 'Created')
    assert.deepEqual(await client.createTransfers([paid]), [{ status: 'Exists', timestamp: created.timestamp }])

    const hold = { id: id(), debitAccountId: 2, creditAccountId: 1, amount: 1500, ledger: 840, code: 2, timeout: 60, flags: { pending: true } }
    const tooMuch = { ...hold, id: id(), amount: 4000n }
    assert.deepEqual((await client.createTransfers([hold, tooMuch])).map((r) => r.status), ['Created', 'ExceedsCredits'])
    assert.deepEqual(await client.pendingStatuses([hold.id, paid.id, 9]), ['Pending', 'None', undefined])
    const post = { id: id(), pendingId: hold.id, amount: POST_ALL, flags: { postPending: true } }
    assert.equal((await client.createTransfers([post]))[0].status, 'Created')

    const [bank, alice] = await client.lookupAccounts([1, 99, 2])
    assert.equal(bank.debitsPosted - bank.creditsPosted, 3500n)
    assert.equal(alice.creditsPosted - alice.debitsPosted, 3500n)
    assert.equal(alice.debitsPending, 0n)
    assert.equal(alice.userData64, 77n)
    assert.equal(alice.flags.debitsMustNotExceedCredits, true)
    assert.deepEqual((await client.listAccounts({ limit: 1, skip: 1 })).map((a) => a.id), [2n])

    const [last, before] = await client.accountTransfers(2, { limit: 2 })
    assert.deepEqual([last.id, before.id], [post.id, hold.id])
    assert.deepEqual((await client.accountTransfers(2, { before: before.timestamp })).map((t) => t.id), [paid.id])
    assert.equal((await client.lookupTransfers([hold.id]))[0].amount, 1500n)
    assert.equal((await client.stats()).transfers, 3)
    assert.equal(await server.stop('SIGTERM'), 0)
  })
})

test('calls that overlap share batches', async () => {
  await withServer(async (client) => {
    await client.createAccounts(ACCOUNTS)
    const before = await client.stats()
    const all = await Promise.all(Array.from({ length: 5000 }, () => client.createTransfers([deposit(1)])))
    assert.ok(all.every(([r]) => r.status === 'Created'))
    const after = await client.stats()
    assert.equal(after.transfers, 5000)
    assert.ok(after.batches - before.batches < 1000, `${after.batches - before.batches} batches`)
  })
})

test('payments go through exactly once while the server is killed again and again', async () => {
  await withServer(async (client, first, directory) => {
    let server = first
    await client.createAccounts(ACCOUNTS)
    let paying = true
    let paid = 0
    const payer = async () => {
      while (paying) {
        const batch = Array.from({ length: 1 + Math.floor(Math.random() * 200) }, () => deposit(1))
        const results = await client.createTransfers(batch)
        assert.ok(results.every((r) => r.status === 'Created' || r.status === 'Exists'))
        paid += batch.length
      }
    }
    const payers = Array.from({ length: 8 }, payer)
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 300))
      assert.equal(await server.stop('SIGKILL'), 'SIGKILL')
      server = await serve(directory, first.port)
    }
    paying = false
    await Promise.all(payers)
    const [, alice] = await client.lookupAccounts([1, 2])
    assert.equal(alice.creditsPosted, BigInt(paid))
    assert.equal((await client.stats()).transfers, paid)
    client.close()
    assert.equal(await server.stop('SIGTERM'), 0)
    const audit = spawn(PROGRAM, ['audit', directory])
    assert.equal(await new Promise((resolve) => audit.on('exit', resolve)), 0)
  })
})

test('failures have a name', async () => {
  const silent = net.createServer().listen(0, '127.0.0.1')
  await new Promise((resolve) => silent.on('listening', resolve))
  const client = new Client(`127.0.0.1:${silent.address().port}`, { timeout: 200 })
  await assert.rejects(client.stats(), (e) => e instanceof LedgerError && e.status === 'NoAnswer')
  const waiting = client.stats()
  client.close()
  await assert.rejects(waiting, { status: 'Closed' })
  silent.close()
  await assert.rejects(client.createTransfers([{ id: -1 }]), RangeError)
  await assert.rejects(client.createTransfers([{ id: 1, flags: { pnding: true } }]), TypeError)
  assert.throws(() => new Client('nowhere'), TypeError)
})

test('new ids grow', () => {
  const ids = Array.from({ length: 1000 }, () => id())
  assert.ok(ids.every((one, i) => i === 0 || one > ids[i - 1]))
  assert.ok(ids[999] < 1n << 128n)
})
