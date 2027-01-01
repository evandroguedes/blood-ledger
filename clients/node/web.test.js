// Runs the web API in front of real servers. Build the program first:
//   blood build tiger_blood.main -o tiger-blood
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Client, id } from './index.js'
import { PROGRAM, serve, serveWeb, withCluster, withServer } from './server.js'

const ACCOUNTS = [
  { id: 1, ledger: 840, code: 1 },
  { id: 2, ledger: 840, code: 2, flags: ['debits_must_not_exceed_credits', 'history'] },
]
const deposit = (amount, more = {}) => ({ id: `${id()}`, debit_account_id: 1, credit_account_id: 2, amount, ledger: 840, code: 1, ...more })

/** Asks the web API and answers the status and the JSON. */
async function ask(web, path, body, headers = {}) {
  const response = await fetch(`${web.url}${path}`, body === undefined ? { headers } : { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return { status: response.status, headers: response.headers, ...(await response.json()) }
}

/** Sends `text` as it is, in `pieces`, and answers all that comes back until the other side hangs up. */
function raw(web, pieces, pause = 20) {
  return new Promise((resolve, reject) => {
    let answer = ''
    const socket = net.connect(web.port, '127.0.0.1', async () => {
      for (const piece of [pieces].flat()) {
        socket.write(piece)
        await sleep(pause)
      }
    })
    socket.on('data', (chunk) => { answer += chunk })
    socket.on('end', () => resolve(answer))
    socket.on('error', reject)
  })
}

/** Runs `run` with a server and the web API in front of it. */
const withWeb = (run, options) => withServer(async (client, server, directory) => {
  const web = await serveWeb(`127.0.0.1:${server.port}`, options)
  try {
    await run(web, client, server, directory)
  } finally {
    await web.stop('SIGKILL')
  }
})

test('money moves, is held, posted and found over HTTP', async () => {
  await withWeb(async (web, client) => {
    const made = await ask(web, '/v1/accounts', ACCOUNTS)
    assert.equal(made.status, 200)
    assert.deepEqual(made.results.map((r) => [r.id, r.status]), [['1', 'Created'], ['2', 'Created']])

    const hold = deposit(300, { debit_account_id: 2, credit_account_id: 1, flags: ['pending'], timeout: 3600, user_data_64: '77' })
    assert.equal((await ask(web, '/v1/transfers', [deposit(1000), hold])).status, 200)
    assert.equal((await ask(web, `/v1/transfers/${hold.id}`)).pending_status, 'Pending')
    assert.equal((await ask(web, '/v1/accounts/2')).debits_pending, '300')
    // Without an amount, all of it.
    assert.equal((await ask(web, '/v1/transfers', { id: `${id()}`, pending_id: hold.id, flags: ['post_pending'] })).status, 200)
    assert.equal((await ask(web, `/v1/transfers/${hold.id}`)).pending_status, 'Posted')

    const two = await ask(web, '/v1/accounts/2')
    assert.deepEqual([two.credits_posted, two.debits_posted, two.debits_pending, two.code, two.flags], ['1000', '300', '0', 2, ACCOUNTS[1].flags])
    assert.deepEqual((await client.lookupAccounts([2]))[0].creditsPosted, 1000n, 'other clients see the same')

    assert.deepEqual((await ask(web, '/v1/transfers?user_data_64=77')).transfers.map((t) => t.id).includes(hold.id), true)
    const { balances } = await ask(web, '/v1/accounts/2/balances')
    assert.deepEqual(balances.map((b) => [b.credits_posted, b.debits_posted, b.debits_pending]), [['1000', '0', '0'], ['1000', '0', '300'], ['1000', '300', '0']])

    const feed = await ask(web, '/v1/changes')
    assert.deepEqual(feed.changes.map((c) => c.transfer.amount), ['1000', '300', '300'])
    assert.equal(feed.changes[0].credit_account.balance.credits_posted, '1000')
    const later = await ask(web, feed.next)
    assert.deepEqual([later.changes, later.next], [[], feed.next], 'the link stays good for what comes next')
    await ask(web, '/v1/transfers', deposit(5))
    assert.equal((await ask(web, feed.next)).changes.length, 1)
  })
})

test('a payment that was refused never looks as if it was made', async () => {
  await withWeb(async (web) => {
    await ask(web, '/v1/accounts', ACCOUNTS)
    const poor = { ...deposit(1), debit_account_id: 2, credit_account_id: 1 }
    const good = deposit(5)
    const mixed = await ask(web, '/v1/transfers', [{ ...poor }, good])
    assert.equal(mixed.status, 422)
    assert.deepEqual(mixed.results.map((r) => r.status), ['ExceedsCredits', 'Created'])
    // Sent again after the answer was lost.
    const again = await ask(web, '/v1/transfers', good)
    assert.deepEqual([again.status, again.results[0].status, again.results[0].timestamp], [200, 'Exists', mixed.results[1].timestamp])
    const other = await ask(web, '/v1/transfers', { ...good, amount: 6 })
    assert.deepEqual([other.status, other.results[0].status], [422, 'ExistsWithDifferentAmount'])
    // One mistake in the JSON, and nothing of the request happens.
    const typo = await ask(web, '/v1/transfers', [deposit(7), { ...deposit(8), amount: undefined, ammount: 8 }])
    assert.equal(typo.status, 400)
    assert.match(typo.error, /transfer 1: there is no field "ammount"/)
    assert.equal((await ask(web, '/v1/accounts/2')).credits_posted, '5')
    assert.deepEqual([(await ask(web, '/v1/accounts/99')).status, (await ask(web, '/v1/accounts/99/transfers')).status, (await ask(web, '/v1/accounts/99/balances')).status, (await ask(web, '/v1/transfers/99')).status], [404, 404, 404, 404])
  })
})

test('requests that arrive together share batches, and each gets its own answer', async () => {
  await withWeb(async (web, client) => {
    await ask(web, '/v1/accounts', ACCOUNTS)
    const before = await client.stats()
    const requests = Array.from({ length: 200 }, (_, i) => [deposit(i + 1), ...(i % 3 === 0 ? [{ ...deposit(1), ledger: 1 }] : []), ...(i % 7 === 0 ? [deposit(1, { flags: ['linked'] })] : [])])
    const answers = await Promise.all(requests.map((transfers) => ask(web, '/v1/transfers', transfers)))
    answers.forEach((answer, i) => {
      assert.deepEqual(answer.results.map((r) => r.id), requests[i].map((t) => t.id))
      // A chain that one request leaves open must not take the next request with it.
      const expected = ['Created', ...(i % 3 === 0 ? ['TransferMustHaveTheSameLedgerAsAccounts'] : []), ...(i % 7 === 0 ? ['LinkedEventChainOpen'] : [])]
      assert.deepEqual(answer.results.map((r) => r.status), expected)
      assert.equal(answer.status, expected.length === 1 ? 200 : 422)
    })
    assert.equal((await ask(web, '/v1/accounts/2')).credits_posted, `${(200 * 201) / 2}`)
    const batches = (await client.stats()).batches - before.batches
    assert.ok(batches < 150, `${batches} batches for 200 requests`)
  })
})

test('a list is read to its end by following the links', async () => {
  await withWeb(async (web) => {
    await ask(web, '/v1/accounts', ACCOUNTS)
    const made = Array.from({ length: 25 }, (_, i) => deposit(i + 1, { user_data_32: 1 + (i % 2) }))
    await ask(web, '/v1/transfers', made)
    const all = async (path, name) => {
      const found = []
      for (let next = path; next; ) {
        const page = await ask(web, next)
        assert.equal(page.status, 200)
        found.push(...page[name])
        next = page.next
      }
      return found
    }
    const ids = made.map((t) => t.id)
    const even = ids.filter((_, i) => i % 2 === 0)
    assert.deepEqual((await all('/v1/transfers?limit=4', 'transfers')).map((t) => t.id), ids)
    assert.deepEqual((await all('/v1/transfers?limit=5&reversed=true', 'transfers')).map((t) => t.id), ids.toReversed())
    assert.deepEqual((await all('/v1/transfers?limit=3&user_data_32=1', 'transfers')).map((t) => t.id), even)
    assert.deepEqual((await all('/v1/accounts/2/transfers?limit=4', 'transfers')).map((t) => t.id), ids.toReversed())
    assert.equal((await all('/v1/accounts/2/balances?limit=4', 'balances')).length, 25)
    assert.deepEqual((await all('/v1/accounts?limit=1', 'accounts')).map((a) => a.id), ['1', '2'])
  })
})

/** Like `ask`, for headers that `fetch` won't send. */
function statusWith(web, path, headers, method = 'GET') {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: web.port, path, method, headers }, (response) => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    })
    request.on('error', reject)
    request.end(method === 'POST' ? '[]' : undefined)
  })
}

test('a web page of someone else gets nothing, and changes nothing', async () => {
  await withWeb(async (web) => {
    const json = { 'Content-Type': 'application/json' }
    const self = `127.0.0.1:${web.port}`
    assert.equal(await statusWith(web, '/v1/accounts', { ...json, Origin: `http://${self}` }, 'POST'), 200)
    assert.equal(await statusWith(web, '/v1/accounts', { ...json, Origin: 'https://evil.example' }, 'POST'), 403)
    assert.equal(await statusWith(web, '/v1/accounts', { Origin: 'https://evil.example', 'Content-Type': 'text/plain' }, 'POST'), 403)
    assert.equal(await statusWith(web, '/v1/accounts', { 'Content-Type': 'text/plain' }, 'POST'), 415)
    assert.equal(await statusWith(web, '/v1/accounts', { Host: `evil.example:${web.port}` }), 403)
    assert.equal(await statusWith(web, '/v1/accounts', { 'X-Forwarded-For': '10.1.1.1' }), 403)
    // What a browser asks before it sends JSON elsewhere is not granted.
    const preflight = await fetch(`${web.url}/v1/transfers`, { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST' } })
    assert.ok(preflight.status >= 400 && ![...preflight.headers.keys()].some((name) => name.startsWith('access-control')))
    const page = await fetch(`${web.url}/`)
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'/)
    assert.match(await page.text(), /<title>tiger-blood/)
  })
})

test('with a token, others are let in, but only with it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ledger-'))
  const file = join(directory, 'web.token')
  const failed = async (...options) => {
    const error = await promisify(execFile)(PROGRAM, ['web', '127.0.0.1:1', ...options]).then(() => undefined, (e) => e)
    assert.ok(error?.code > 0, 'it must not start')
    return error.stderr
  }
  try {
    assert.match(await failed('--listen', '0.0.0.0:0'), /others could reach/)
    await writeFile(file, 'short\n')
    assert.match(await failed('--listen', '0.0.0.0:0', '--token-file', file), /16 characters or more/)
    assert.match(await failed('--token-file', join(directory, 'missing')), /missing/)
    await writeFile(file, 'correct-horse-battery\n')
    await withWeb(async (web) => {
      assert.match(web.said(), /nothing is encrypted/)
      const right = { Authorization: 'Bearer correct-horse-battery' }
      assert.equal((await ask(web, '/v1/accounts', ACCOUNTS)).status, 401)
      assert.equal((await ask(web, '/v1/accounts', ACCOUNTS, { Authorization: 'Bearer correct-horse-batterz' })).status, 401)
      assert.equal((await ask(web, '/v1/accounts', ACCOUNTS, right)).status, 200)
      assert.equal(await statusWith(web, '/v1/accounts', { ...right, Host: 'ledger.example', 'X-Forwarded-For': '10.1.1.1' }), 200)
      assert.equal((await fetch(`${web.url}/`)).status, 200)
    }, ['--listen', '0.0.0.0:0', '--token-file', file])
  } finally {
    await rm(directory, { recursive: true })
  }
  await withWeb(async (web) => {
    assert.equal((await ask(web, '/v1/accounts', ACCOUNTS)).status, 403)
    assert.deepEqual((await ask(web, '/v1/accounts')).accounts, [])
  }, ['--read-only'])
})

test('requests in pieces, several at once and broken ones', async () => {
  await withWeb(async (web) => {
    await ask(web, '/v1/accounts', ACCOUNTS)
    const host = `Host: localhost:${web.port}\r\n`
    const body = JSON.stringify(deposit(10))
    const post = `POST /v1/transfers HTTP/1.1\r\n${host}Content-Type: application/json\r\nContent-Length: ${body.length}\r\n`
    const close = `GET /v1/accounts/2 HTTP/1.1\r\n${host}Connection: close\r\n\r\n`
    // Cut anywhere, and followed by the next request without a pause.
    const whole = `${post}\r\n${body}${close}`
    const answer = await raw(web, whole.match(/[^]{1,40}/g), 2)
    assert.equal(answer.split('HTTP/1.1 200 OK').length, 3)
    assert.match(answer, /"credits_posted":"10"/)
    assert.equal((await raw(web, close.repeat(3))).split('HTTP/1.1 ').length, 2, 'nothing after the last request is answered')
    assert.match(await raw(web, [`${post}Expect: 100-continue\r\n\r\n`, body.slice(0, 5), body.slice(5), close], 50), /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 OK[^]*"Exists"[^]*HTTP\/1\.1 200 OK/)
    assert.match(await raw(web, `HEAD /v1/status HTTP/1.1\r\n${host}Connection: close\r\n\r\n`), /^HTTP\/1\.1 200 OK[^]*Content-Length: \d{3}[^]*\r\n\r\n$/)

    assert.match(await raw(web, 'hello\r\n\r\n'), /^HTTP\/1\.1 400 /)
    assert.match(await raw(web, `GET / HTTP/1.1\r\n${host}X: ${'x'.repeat(20000)}`), /^HTTP\/1\.1 431 /)
    assert.match(await raw(web, `POST /v1/transfers HTTP/1.1\r\n${host}Transfer-Encoding: chunked\r\n\r\n1\r\n[\r\n`), /^HTTP\/1\.1 411 /)
    // Refused by its length, though it goes on sending: the answer still has to arrive.
    assert.match(await raw(web, [`POST /v1/transfers HTTP/1.1\r\n${host}Content-Type: application/json\r\nContent-Length: 100000000\r\n\r\n`, ...Array(20).fill('x'.repeat(65536))], 1), /^HTTP\/1\.1 413 [^]*too long/)
    const many = await ask(web, '/v1/transfers', Array(8191).fill({ id: 1, amount: 1 }))
    assert.equal(many.status, 413)
    assert.equal((await ask(web, '/v1/status')).ok, true, 'and it still works')
  })
})

test('full batches go through, and idle connections make way for new ones', async () => {
  await withWeb(async (web) => {
    await ask(web, '/v1/accounts', ACCOUNTS)
    const big = (2n ** 128n - 2n).toString()
    const batch = Array.from({ length: 8190 }, () => deposit(1, { user_data_128: big, user_data_64: '18446744073709551615', user_data_32: 4294967295 }))
    const { status, results } = await ask(web, '/v1/transfers', batch)
    assert.deepEqual([status, results.length, results.every((r) => r.status === 'Created')], [200, 8190, true])
    const idle = Array.from({ length: 300 }, () => net.connect(web.port, '127.0.0.1').on('error', () => {}))
    await Promise.all(idle.map((socket) => new Promise((resolve) => socket.on('connect', resolve))))
    await sleep(200)
    assert.equal((await ask(web, '/v1/accounts/2')).credits_posted, '8190')
    for (const socket of idle) socket.destroy()
  })
})

test('the web API says when its server is away, and goes on when it is back', async () => {
  await withWeb(async (web, client, server, directory) => {
    await ask(web, '/v1/accounts', ACCOUNTS)
    await sleep(2500)
    const well = await ask(web, '/v1/status')
    assert.deepEqual([well.status, well.ok, well.servers.length, well.servers[0].role, well.servers[0].accounts], [200, true, 1, 'leader', 2])
    assert.equal((await client.stats()).refused, 0, 'watching a server is no trouble for it')
    await server.stop('SIGKILL')
    const payment = deposit(10)
    const lost = await ask(web, '/v1/transfers', payment)
    assert.equal(lost.status, 503)
    assert.ok(lost.headers.get('retry-after'))
    for (let tries = 0; (await ask(web, '/v1/status')).ok; tries++) {
      assert.ok(tries < 100)
      await sleep(50)
    }
    assert.equal((await ask(web, '/v1/status')).status, 503)
    const again = await serve(directory, server.port)
    try {
      let paid
      for (let tries = 0; (paid = await ask(web, '/v1/transfers', payment)).status !== 200; tries++) {
        assert.ok(tries < 200, paid.error)
        await sleep(50)
      }
      assert.equal((await ask(web, '/v1/accounts/2')).credits_posted, '10')
    } finally {
      await again.stop('SIGKILL')
    }
    // Told to stop, it does.
    assert.equal(await web.stop('SIGTERM'), 0)
  })
})

test('payments over HTTP go through exactly once while the leader is killed again and again', async () => {
  await withCluster(async (client, cluster) => {
    const web = await serveWeb(cluster.addresses.join(','))
    try {
      assert.equal((await ask(web, '/v1/accounts', ACCOUNTS)).status, 200)
      let paid = 0
      let done = false
      const pay = async () => {
        while (!done) {
          const payment = deposit(1)
          // As docs/web.md says: the same again, until the answer is known.
          for (;;) {
            const { status, results } = await ask(web, '/v1/transfers', payment)
            if (status === 200) break
            assert.equal(status, 503, JSON.stringify(results))
            await sleep(20)
          }
          paid++
        }
      }
      const payers = Array.from({ length: 8 }, pay)
      /** Waits until the status, which is renewed every second, fits. */
      const until = async (fits) => {
        for (let tries = 0; tries < 200; tries++) {
          const status = await ask(web, '/v1/status')
          if (fits(status)) return status
          await sleep(50)
        }
        assert.fail('the servers did not get there')
      }
      for (let kill = 0; kill < 4; kill++) {
        const { servers } = await until((s) => s.ok && s.servers.length === 3 && s.servers.every((one) => one.answers))
        const leader = servers.find((one) => one.role === 'leader').server
        const before = paid
        await cluster.stop(leader)
        const { servers: left } = await until((s) => s.ok && s.servers.some((one) => !one.answers))
        assert.deepEqual(left.filter((one) => !one.answers).map((one) => one.server), [leader])
        assert.notEqual(left.find((one) => one.role === 'leader').server, leader)
        while (paid < before + 200) await sleep(20)
        await cluster.start(leader)
      }
      done = true
      await Promise.all(payers)
      assert.equal((await ask(web, '/v1/accounts/2')).credits_posted, `${paid}`)
      const fresh = new Client(cluster.addresses)
      assert.equal((await fresh.lookupAccounts([2]))[0].creditsPosted, BigInt(paid))
      fresh.close()
    } finally {
      await web.stop('SIGKILL')
    }
  })
})
