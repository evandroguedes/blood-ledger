// Runs a real cluster of three servers, and kills them. Build the server first:
//   blood build blood_ledger.main -o blood-ledger
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { cp, rm } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { Client, id } from './index.js'
import { PROGRAM, withCluster } from './server.js'

const ACCOUNTS = [
  { id: 1, ledger: 840, code: 1 },
  { id: 2, ledger: 840, code: 2 },
]
const deposit = (amount) => ({ id: id(), debitAccountId: 1, creditAccountId: 2, amount, ledger: 840, code: 1 })

/** What each server says about itself, or null for one that does not answer. */
function look(cluster) {
  return Promise.all(cluster.addresses.map(async (address) => {
    const one = new Client(address, { timeout: 1000 })
    try {
      return await one.stats()
    } catch {
      return null
    } finally {
      one.close()
    }
  }))
}

/** Waits until all servers are up, one leads, and all have run the same log. */
async function agreed(cluster) {
  for (let tries = 0; tries < 300; tries++) {
    const all = await look(cluster)
    if (all.every(Boolean) && all.some((s) => s.role === 'leader') && all.every((s) => s.log === all[0].log)) return all
    await sleep(50)
  }
  assert.fail('the servers did not come to agree')
}

test('a cluster answers whichever server is asked first', async () => {
  await withCluster(async (client, cluster) => {
    assert.deepEqual((await client.createAccounts(ACCOUNTS)).map((r) => r.status), ['Created', 'Created'])
    for (let first = 0; first < 3; first++) {
      const addresses = [0, 1, 2].map((i) => cluster.addresses[(first + i) % 3])
      const other = new Client(first === 0 ? addresses : addresses.join(','))
      assert.equal((await other.createTransfers([deposit(10)]))[0].status, 'Created')
      assert.equal((await other.lookupAccounts([2]))[0].creditsPosted, BigInt(10 * (first + 1)))
      other.close()
    }
    const all = await agreed(cluster)
    const leader = all.findIndex((s) => s.role === 'leader')
    assert.deepEqual(all.map((s) => s.role).sort(), ['follower', 'follower', 'leader'])
    assert.ok(all.every((s, i) => s.servers === 3 && s.server === i && s.leader === leader && s.transfers === 3 && s.accounts === 2))
  })
})

test('a cluster loses no payment while its leader is killed again and again', async () => {
  await withCluster(async (client, cluster) => {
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
    let kills = 0
    const terms = new Set()
    while (kills < 6) {
      await sleep(200 + Math.random() * 400)
      const all = await look(cluster)
      const leader = all.findIndex((s) => s?.role === 'leader')
      if (leader < 0) continue
      terms.add(all[leader].term)
      assert.equal(await cluster.stop(leader, 'SIGKILL'), 'SIGKILL')
      kills += 1
      await sleep(Math.random() * 600)
      await cluster.start(leader)
    }
    paying = false
    await Promise.all(payers)
    assert.ok(terms.size >= 4 && paid > 1000, `${terms.size} leaders, ${paid} payments`)

    // Every payment is there once, on every server.
    const [, alice] = await client.lookupAccounts([1, 2])
    assert.equal(alice.creditsPosted, BigInt(paid))
    const all = await agreed(cluster)
    assert.ok(all.every((s) => s.transfers === paid), `${all.map((s) => s.transfers)} of ${paid}`)
    client.close()
    for (let i = 0; i < 3; i++) assert.equal(await cluster.stop(i, 'SIGTERM'), 0)
    for (const directory of cluster.directories) {
      const audit = spawn(PROGRAM, ['audit', directory], { stdio: ['ignore', 'pipe', 'inherit'] })
      let said = ''
      audit.stdout.on('data', (chunk) => (said += chunk))
      assert.equal(await new Promise((resolve) => audit.on('exit', resolve)), 0)
      assert.match(said, new RegExp(`ok: 2 accounts, ${paid} transfers`))
    }
  })
})

test('a cluster works with one server down, and waits with two down', async () => {
  await withCluster(async (client, cluster) => {
    await client.createAccounts(ACCOUNTS)
    const leader = (await agreed(cluster)).findIndex((s) => s.role === 'leader')
    const [one, two] = [0, 1, 2].filter((i) => i !== leader)
    await cluster.stop(one)
    assert.equal((await client.createTransfers([deposit(1)]))[0].status, 'Created')

    // Without most of its servers a cluster must not confirm anything: it can't know that the
    // others have not gone on without it.
    await cluster.stop(two)
    const hasty = new Client(cluster.addresses, { timeout: 1500 })
    const late = deposit(2)
    await assert.rejects(hasty.createTransfers([late]), { status: 'NoAnswer' })
    await assert.rejects(hasty.lookupAccounts([2]), { status: 'NoAnswer' })
    hasty.close()

    await cluster.start(two)
    assert.match((await client.createTransfers([late]))[0].status, /Created|Exists/)
    assert.equal((await client.lookupAccounts([2]))[0].creditsPosted, 3n)
    await cluster.start(one)
    assert.ok((await agreed(cluster)).every((s) => s.transfers === 2))
  })
})

test('a new server takes the place of one whose disk is lost', async () => {
  await withCluster(async (client, cluster) => {
    await client.createAccounts(ACCOUNTS)
    const pay = async (count) => {
      for (const r of await client.createTransfers(Array.from({ length: count }, () => deposit(1)))) assert.equal(r.status, 'Created')
    }
    /** Waits until server `i` has caught up, with a vote and this many transfers. */
    const whole = async (i, transfers) => {
      for (let tries = 0; tries < 300; tries++) {
        const s = (await look(cluster))[i]
        if (s && s.role !== 'joining' && s.transfers === transfers) return
        await sleep(50)
      }
      assert.fail(`server ${i} did not catch up`)
    }
    await pay(300)

    // Server 2 loses its disk. A new one starts with nothing, and gets it all from the others.
    await cluster.stop(2)
    await rm(cluster.directories[2], { recursive: true })
    execFileSync(PROGRAM, ['replace', cluster.directories[2], '--replica', '2', '--replicas', '3'])
    await cluster.start(2)
    await whole(2, 300)
    // Its vote counts: with server 0 gone too, the cluster still has two of three.
    await cluster.stop(0)
    await pay(100)

    // Server 0's disk is lost as well. Its place is taken by a copy of server 1, made while
    // server 1 was stopped, so there is little left to fetch.
    await rm(cluster.directories[0], { recursive: true })
    assert.equal(await cluster.stop(1, 'SIGTERM'), 0)
    await cp(cluster.directories[1], cluster.directories[0], { recursive: true })
    const said = execFileSync(PROGRAM, ['replace', cluster.directories[0], '--replica', '0'], { encoding: 'utf8' })
    assert.match(said, /takes the place of server 0/)
    await Promise.all([cluster.start(0), cluster.start(1)])
    await whole(0, 400)
    await cluster.stop(1)
    await pay(100)
    await cluster.start(1)

    const all = await agreed(cluster)
    assert.ok(all.every((s, i) => s.server === i && s.transfers === 500), `${all.map((s) => s.transfers)}`)
    assert.equal((await client.lookupAccounts([2]))[0].creditsPosted, 500n)
  })
})
