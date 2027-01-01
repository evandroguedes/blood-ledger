// Runs a real server, and kills it. Build the server first:
//   blood build tiger_blood.main -o tiger-blood
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { once } from 'node:events'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, LedgerError, POST_ALL, id } from './index.js'
import { PROGRAM, serve, withServer } from './server.js'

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

test('past balances, queries and changes', async () => {
  await withServer(async (client) => {
    await client.createAccounts([ACCOUNTS[0], { ...ACCOUNTS[1], flags: { debitsMustNotExceedCredits: true, history: true } }])
    const made = []
    for (const [i, amount] of [500, 70, 3].entries()) {
      const transfer = { ...deposit(amount), userData128: 9n, userData32: i }
      made.push({ ...transfer, timestamp: (await client.createTransfers([transfer]))[0].timestamp })
    }
    const balances = await client.accountBalances(2)
    assert.deepEqual(balances.map((b) => [b.timestamp, b.creditsPosted]), [[made[0].timestamp, 500n], [made[1].timestamp, 570n], [made[2].timestamp, 573n]])
    const [then] = await client.accountBalances(2, { timestampMax: made[2].timestamp - 1n, limit: 1, reversed: true })
    assert.deepEqual(then, balances[1])
    assert.deepEqual(await client.accountBalances(1), [])

    assert.deepEqual((await client.queryTransfers({ userData128: 9 })).map((t) => t.id), made.map((t) => t.id))
    assert.deepEqual((await client.queryTransfers({ userData128: 9, userData32: 2, code: 1 })).map((t) => t.id), [made[2].id])
    assert.deepEqual((await client.queryTransfers({ ledger: 840, limit: 2, reversed: true })).map((t) => t.id), [made[2].id, made[1].id])
    assert.deepEqual(await client.queryTransfers({ timestampMax: new Date(Date.now() - 3_600_000) }), [])
    assert.deepEqual((await client.queryAccounts({ userData64: 77 })).map((a) => a.id), [2n])
    await assert.rejects(client.queryTransfers({ userdata64: 1 }), TypeError)

    const changes = await client.changes()
    assert.deepEqual(changes.map((c) => [c.kind, c.transfer.id, c.timestamp]), made.map((t) => ['SinglePhase', t.id, t.timestamp]))
    assert.equal(changes[1].creditAccount.balance.creditsPosted, 570n)
    assert.equal(changes[1].creditAccount.userData64, 77n)
    assert.equal(changes[1].debitAccount.balance, undefined)
    assert.deepEqual(await client.changes({ after: made[0].timestamp, limit: 1 }), [changes[1]])
    assert.deepEqual(await client.changes({ after: made[2].timestamp }), [])
  })
})

test('a query for more than one answer holds gets it all', async () => {
  await withServer(async (client) => {
    await client.createAccounts([ACCOUNTS[0], { ...ACCOUNTS[1], flags: { history: true } }])
    const batch = Array.from({ length: 8190 }, () => ({ ...deposit(1), userData32: 5 }))
    for (let i = 0; i < 3; i++) await client.createTransfers(batch.map((t) => ({ ...t, id: id() })))
    for (const reversed of [false, true]) {
      const all = await client.queryTransfers({ userData32: 5, limit: 1e6, reversed })
      assert.equal(new Set(all.map((t) => t.id)).size, 24570)
      assert.equal(all.length, 24570)
      assert.equal((await client.queryTransfers({ userData32: 5, limit: 9000, reversed })).length, 9000)
      const balances = await client.accountBalances(2, { limit: 1e6, reversed })
      assert.deepEqual([balances.length, balances.at(reversed ? 0 : -1).creditsPosted], [24570, 24570n])
    }
    let count = 0
    let last = 0n
    for await (const change of client.followChanges({ interval: 5 })) {
      assert.ok(change.timestamp > last)
      last = change.timestamp
      if (++count === 24570) client.createTransfers([deposit(7)])
      if (count === 24571) {
        assert.equal(change.transfer.amount, 7n)
        break
      }
    }
  })
})

test('the commands work with a server', async () => {
  await withServer(async (client, server) => {
    const at = `127.0.0.1:${server.port}`
    const text = '9007199254740993'
    command('account', at, '1', '--user-data-64', '7')
    command('account', at, '2', '--history')
    command('transfer', at, '3', '--debit', '1', '--credit', '2', '--amount', text, '--user-data-128', '8')
    assert.match(command('balances', at, '2'), new RegExp(`\\n\\S+Z +0 +${text} +0 +0\\n$`))
    assert.match(command('search', at, '--user-data-128', '8'), new RegExp(` 3 +1 +2 +${text} +Transfer `))
    assert.match(command('search', at, '--accounts', '--user-data-64', '7'), /\n +1 +1 +1 /)
    const [change] = command('changes', at).trim().split('\n').map((line) => JSON.parse(line))
    const [{ timestamp }] = await client.lookupTransfers([3])
    assert.deepEqual([change.type, change.timestamp, change.transfer.amount, change.credit_account.credits_posted], ['single_phase', String(timestamp), text, text])

    const follow = spawn(PROGRAM, ['changes', at, '--after', String(timestamp), '--follow'], { stdio: ['ignore', 'pipe', 'inherit'] })
    await client.createTransfers([{ id: 4, debitAccountId: 1, creditAccountId: 2, amount: 1, ledger: 1, code: 1 }])
    const [line] = await once(follow.stdout, 'data')
    follow.kill()
    assert.equal(JSON.parse(line).transfer.id, 4)
  })
})

test('following ends when the client is closed', async () => {
  await withServer(async (client) => {
    await client.createAccounts(ACCOUNTS)
    await client.createTransfers([deposit(1)])
    for await (const _ of client.followChanges({ interval: 5 })) setTimeout(() => client.close(), 20)
  })
})

test('a history that began elsewhere is imported, while others pay', async () => {
  await withServer(async (client) => {
    const day = (n) => new Date(Date.UTC(2020, 0, n))
    const imported = { imported: true }
    const accounts = ACCOUNTS.map((a, i) => ({ ...a, flags: { ...a.flags, imported: true }, timestamp: day(i + 1) }))
    assert.deepEqual((await client.createAccounts(accounts)).map((r) => r.status), ['Created', 'Created'])
    const old = [3, 4, 5].map((n) => ({ ...deposit(n), flags: imported, timestamp: day(n) }))
    assert.deepEqual((await client.createTransfers([old[0], { ...old[1], timestamp: day(3) }, deposit(1)])).map((r) => r.status), ['Created', 'ImportedEventTimestampMustNotRegress', 'ImportedEventExpected'])
    assert.deepEqual((await client.createTransfers(old)).map((r) => r.status), ['Exists', 'Created', 'Created'])
    // Requests of both kinds at once never end up in one batch.
    const mixed = await Promise.all(Array.from({ length: 40 }, (_, i) => client.createTransfers([i % 3 ? deposit(1) : { ...old[0], id: id() }])))
    mixed.forEach(([r], i) => assert.equal(r.status, i % 3 ? 'Created' : 'ImportedEventTimestampMustNotRegress'))
    const [first] = await client.queryTransfers({ timestampMax: day(3) })
    assert.deepEqual([first.id, first.timestamp], [old[0].id, 1577836800000000000n + 2n * 86400000000000n])
  })
})

/** Runs the program and answers what it writes. */
function command(...args) {
  return execFileSync(PROGRAM, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

test('a ledger of the version before is brought up to date', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-'))
  try {
    execFileSync('tar', ['-xzf', new URL('../../tests/version-2.tar.gz', import.meta.url).pathname, '-C', directory])
    const bank = join(directory, 'version-2')
    assert.match(command('audit', bank), /^ok: 40 accounts, 120 transfers/)
    const server = await serve(bank)
    const client = new Client(`127.0.0.1:${server.port}`)
    try {
      // What was in it can be found, and what is new works.
      const multiples = Array.from({ length: 24 }, (_, i) => BigInt(i * 5 + 3))
      assert.deepEqual((await client.queryTransfers({ userData32: 3 })).map((t) => t.id), multiples)
      assert.equal((await client.queryAccounts({ userData64: 2 })).length, 10)
      const before = await client.changes()
      assert.equal(before.filter((c) => c.kind !== 'TwoPhaseExpired').length, 120)
      await client.createAccounts([{ id: 99, ledger: 1, code: 1, flags: { history: true } }])
      await client.createTransfers([{ id: 999, debitAccountId: 1, creditAccountId: 99, amount: 5, ledger: 1, code: 1, userData32: 3 }])
      assert.equal((await client.accountBalances(99))[0].creditsPosted, 5n)
      assert.equal((await client.queryTransfers({ userData32: 3 })).length, 25)
    } finally {
      client.close()
      await server.stop('SIGTERM')
    }
    assert.match(command('audit', bank), /^ok: 41 accounts, 121 transfers/)
  } finally {
    await rm(directory, { recursive: true })
  }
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
