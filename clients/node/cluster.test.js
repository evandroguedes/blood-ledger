// Runs a real cluster of three servers, and kills them. Build the server first:
//   blood build tiger_blood.main -o tiger-blood
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { cp, open, readdir, rm } from 'node:fs/promises'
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

/** Changes one byte in every `every` of a file, from `first` on, and answers how many. */
async function damage(path, first, every = Infinity) {
  const file = await open(path, 'r+')
  try {
    const { size } = await file.stat()
    let count = 0
    for (let at = first < 0 ? size + first : first; at < size; at += every) {
      const { buffer } = await file.read(Buffer.alloc(1), 0, 1, at)
      buffer[0] ^= 0x10
      await file.write(buffer, 0, 1, at)
      count++
    }
    return count
  } finally {
    await file.close()
  }
}

test('servers of a cluster repair damaged disks, and catch up after a long time away', async () => {
  await withCluster(async (client, cluster) => {
    await client.createAccounts(ACCOUNTS)
    let paid = 0
    const pay = async (batches) => {
      for (let n = 0; n < batches; n++) {
        for (const r of await client.createTransfers(Array.from({ length: 8000 }, () => deposit(1)))) assert.match(r.status, /Created|Exists/)
        paid += 8000
      }
    }
    /** Waits until every server is well and has everything. */
    const well = async () => {
      for (let tries = 0; tries < 400; tries++) {
        const all = await look(cluster)
        if (all.every((s) => s && ['leader', 'follower'].includes(s.role) && s.transfers === paid)) return all
        await sleep(50)
      }
      assert.fail(`not well: ${JSON.stringify(await look(cluster))} ${cluster.said.join('\n--\n')}`)
    }

    // Server 2 is away until the others have long deleted the logs from when it left.
    await pay(2)
    await well()
    await cluster.stop(2)
    await pay(40)
    await cluster.start(2)
    await well()
    assert.match(cluster.said[2], /takes over the ledger of server/)

    // Two servers get a damaged page here and there, and find that by themselves.
    await pay(3)
    await well()
    for (const i of [0, 1]) assert.equal(await cluster.stop(i, 'SIGTERM'), 0)
    const spots = []
    for (const i of [0, 1]) spots[i] = await damage(`${cluster.directories[i]}/transfers`, 1_000_000 * (i + 1), 9_000_000)
    await Promise.all([cluster.start(0), cluster.start(1)])
    const mended = (i) => cluster.said[i].match(/mended the damage/g)?.length ?? 0
    for (let tries = 0; tries < 400 && (mended(0) < spots[0] || mended(1) < spots[1]); tries++) await sleep(50)
    assert.ok(spots[0] > 3 && mended(0) >= spots[0] && mended(1) >= spots[1], cluster.said.join('\n--\n'))
    await pay(1)

    // Server 2 can't even open what it has.
    await well()
    await cluster.stop(2)
    await damage(`${cluster.directories[2]}/checkpoint`, -100)
    await cluster.start(2)
    await well()
    assert.match(cluster.said[2], /the ledger is damaged: file checkpoint/)
    await pay(1)

    const all = await well()
    assert.ok(all.every((s) => s.log === all[0].log || Math.abs(s.log - all[0].log) < 3))
    for (let i = 0; i < 3; i++) assert.equal(await cluster.stop(i, 'SIGTERM'), 0)
    for (const directory of cluster.directories) {
      assert.match(execFileSync(PROGRAM, ['audit', directory], { encoding: 'utf8' }), new RegExp(`ok: 2 accounts, ${paid} transfers`))
      assert.ok(!(await readdir(directory)).includes('damaged'))
    }
  }, 3, ['--keep-log', '0'])
})

test('every server of a cluster is exchanged for a new one while it works', async () => {
  await withCluster(async (client, cluster) => {
    await client.createAccounts(ACCOUNTS)
    let paying = true
    let paid = 0
    const payer = async () => {
      while (paying) {
        for (const r of await client.createTransfers(Array.from({ length: 50 }, () => deposit(1)))) assert.match(r.status, /Created|Exists/)
        paid += 50
      }
    }
    const payers = Promise.all([payer(), payer()])
    // A failure below is the one to report.
    payers.catch(() => {})
    const wait = async (what, done) => {
      for (let tries = 0; tries < 400; tries++) {
        if (await done()) return
        await sleep(50)
      }
      assert.fail(`${what}: ${JSON.stringify(await look(cluster))} ${cluster.said.join('\n--\n')}`)
    }

    for (let old = 0; old < 3; old++) {
      const i = await cluster.add(cluster.addresses.slice(old))
      await wait('a new server gets a vote', async () => (await client.servers()).find((s) => s.server === i)?.voter)
      // The one that goes may be the leader.
      const said = execFileSync(PROGRAM, ['remove', cluster.addresses.slice(old).join(','), '--server', String(old)], { encoding: 'utf8' })
      assert.match(said, new RegExp(`server ${old} is removed`))
      await wait('the old server hears of it', async () => (await look(cluster))[old]?.role === 'removed')
      assert.equal(await cluster.stop(old, 'SIGTERM'), 0)
    }
    assert.deepEqual(await client.servers(), [3, 4, 5].map((i) => ({ server: i, address: cluster.addresses[i], voter: true })))
    // Nobody may go whom the others need, and only a new server may come.
    await cluster.stop(5)
    await sleep(1000)
    await assert.rejects(client.removeServer(4), { status: 'NotPossible' })
    await assert.rejects(client.addServer(cluster.addresses[3]), { status: 'NotPossible' })
    await cluster.start(5)
    paying = false
    await payers

    // All of them start again, and find each other without being told where.
    for (const i of [3, 4, 5]) assert.equal(await cluster.stop(i, 'SIGTERM'), 0)
    await Promise.all([3, 4, 5].map((i) => cluster.start(i)))
    await wait('all have everything', async () => (await look(cluster)).slice(3).every((s) => s?.transfers === paid && s.servers === 3))
    assert.equal((await client.lookupAccounts([2]))[0].creditsPosted, BigInt(paid))
    const shown = execFileSync(PROGRAM, ['status', cluster.addresses.slice(3).join(',')], { encoding: 'utf8' })
    assert.match(shown, /^ *5 .*\b(leader|follows \d)\b/m)
    // One that was removed stays out, even when it starts again with all that it knew.
    try {
      await cluster.start(0)
      await wait('it hears of it again', async () => (await look(cluster))[0]?.role === 'removed')
    } catch (error) {
      assert.match(error.message, /was removed from its cluster/)
    }
  })
})

test('a cluster that lost most of its disks starts over from the one that is left', async () => {
  await withCluster(async (client, cluster) => {
    await client.createAccounts(ACCOUNTS)
    assert.equal((await client.createTransfers([deposit(7)]))[0].status, 'Created')
    // Some elections, so that the log holds frames of several terms.
    for (let round = 0; round < 2; round++) {
      const leader = (await agreed(cluster)).findIndex((s) => s.role === 'leader')
      await cluster.stop(leader)
      assert.equal((await client.createTransfers([deposit(7)]))[0].status, 'Created')
      await cluster.start(leader)
    }
    const before = (await agreed(cluster))[0].term
    client.close()
    for (let i = 0; i < 3; i++) await cluster.stop(i)

    // Only server 1's disk is left. Whoever does this accepts that what the others confirmed
    // last may be gone, which the ledger can't decide by itself: so the file is deleted by hand.
    for (const i of [0, 2]) {
      await rm(cluster.directories[i], { recursive: true })
      await cp(cluster.directories[1], cluster.directories[i], { recursive: true })
    }
    for (let i = 0; i < 3; i++) {
      await rm(`${cluster.directories[i]}/replica`)
      execFileSync(PROGRAM, ['format', cluster.directories[i], '--replica', String(i), '--replicas', '3'])
    }
    await Promise.all([0, 1, 2].map((i) => cluster.start(i)))
    const again = new Client(cluster.addresses)
    assert.equal((await again.createTransfers([deposit(7)]))[0].status, 'Created')
    assert.equal((await again.lookupAccounts([2]))[0].creditsPosted, 28n)
    again.close()
    // The new cluster counts its terms on from the old one's: its log must tell old from new.
    const all = await agreed(cluster)
    assert.ok(all.every((s) => s.term > before && s.transfers === 4), `${all.map((s) => s.term)} after ${before}`)
  })
})

test('a server that was formatted for another cluster is turned away', async () => {
  await withCluster(async (client, cluster) => {
    await client.createAccounts(ACCOUNTS)
    await cluster.stop(2)
    // It claims the place of server 2, with the right addresses and the wrong cluster number.
    const directory = `${cluster.directories[2]}-stranger`
    execFileSync(PROGRAM, ['format', directory, '--replica', '2', '--replicas', '3', '--cluster-id', '9'])
    const stranger = spawn(PROGRAM, ['serve', directory, '--cluster', cluster.addresses.join(','), '--election-timeout', '300'], { stdio: ['ignore', 'ignore', 'pipe'] })
    const gone = new Promise((resolve) => stranger.on('exit', resolve))
    let said = ''
    stranger.stderr.on('data', (chunk) => (said += chunk))
    try {
      await sleep(1500)
      assert.equal((await client.createTransfers([deposit(1)]))[0].status, 'Created')
      // Nobody voted for it, nobody sent it anything, and it took part in no term.
      const [, , it] = await look(cluster)
      assert.ok(it && it.role !== 'leader' && it.leader === null && it.term === 0 && it.accounts === 0, JSON.stringify(it, (_, v) => (typeof v === 'bigint' ? String(v) : v)))
      assert.match(said, /turned away a server that is not of this cluster/)
    } finally {
      stranger.kill('SIGKILL')
      await gone
    }
    await cluster.start(2)
    const all = await agreed(cluster)
    assert.ok(all.every((s) => s.accounts === 2 && s.transfers === 1))
  })
})
