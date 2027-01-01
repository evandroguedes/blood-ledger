// Runs the examples in the documentation, so that they stay true.
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { execFileSync } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { POST_ALL, id } from './index.js'
import { serveWeb, withServer } from './server.js'

const PAGES = ['README.md', 'clients/node/README.md', 'clients/python/README.md', 'clients/go/README.md', 'docs/architecture.md', 'docs/operations.md', 'docs/protocol.md', 'docs/recipes.md', 'docs/reference.md', 'docs/web.md']
const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), 'utf8')
const examples = (text) => [...text.matchAll(/^```js\n(.*?)^```/gms)].map((match) => match[1])

/** Runs one example. Every event must be created, unless the example names another result. Answers what it logged. */
async function run(example, client) {
  const logged = []
  const strict = (statuses) => {
    for (const { status } of statuses) assert.ok(status === 'Created' || example.includes(status), `${status} in:\n${example}`)
    return statuses
  }
  const checked = {
    createAccounts: async (accounts) => strict(await client.createAccounts(accounts)),
    createTransfers: async (transfers) => strict(await client.createTransfers(transfers)),
    lookupAccounts: (ids) => client.lookupAccounts(ids),
    accountTransfers: (account, options) => client.accountTransfers(account, options),
    accountBalances: (account, options) => client.accountBalances(account, options),
    queryTransfers: (filter) => client.queryTransfers(filter),
    followChanges: (options) => client.followChanges(options),
    close: () => {},
  }
  const Async = (async () => {}).constructor
  const log = (...values) => logged.push(values)
  await new Async('client', 'id', 'POST_ALL', 'console', example)(checked, id, POST_ALL, { log })
  return logged
}

test('the recipes work', async () => {
  const recipes = examples(await read('docs/recipes.md'))
  assert.ok(recipes.length >= 14)
  await withServer(async (client) => {
    for (const recipe of recipes.filter((text) => !text.includes('imported'))) {
      const logged = await run(recipe, client)
      const [alice] = await client.lookupAccounts([10])
      assert.equal(alice.debitsPending, 0n, 'nothing stays on hold')
      if (!recipe.includes('accountTransfers')) continue
      const total = logged.reduce((sum, [, amount]) => sum + amount, 0n)
      assert.equal(total, alice.creditsPosted - alice.debitsPosted, 'the statement adds up to the balance')
    }
    assert.equal((await client.stats()).transfers, 21)
    assert.equal((await client.accountBalances(12)).length, 2)
    assert.equal((await client.queryTransfers({ userData64: 20270042 })).length, 2)
  })
  const importing = recipes.filter((text) => text.includes('imported'))
  assert.equal(importing.length, 1)
  await withServer(async (client) => {
    await run(importing[0], client)
    assert.deepEqual((await client.accountBalances(10)).map((b) => b.creditsPosted - b.debitsPosted), [50_000n, 48_000n, 49_000n])
    assert.equal((await client.changes())[0].timestamp, 1584176700000000000n)
  })
})

test('the example of the README and of the client work', async () => {
  for (const path of ['README.md', 'clients/node/README.md']) {
    const [example] = examples(await read(path))
    await withServer((client) => run(example.replace(/^import .*$|^const client = .*$/gm, ''), client))
  }
})

test('the example frame of the protocol works', async () => {
  const text = await read('docs/protocol.md')
  const frame = Buffer.from(text.match(/^424c4731.*?^0100\w+/ms)[0].replace(/ header|\s/g, ''), 'hex')
  await withServer(async (client, server) => {
    await client.createAccounts([{ id: 1, ledger: 840, code: 1 }])
    const socket = net.connect(server.port, '127.0.0.1')
    socket.write(frame)
    const answer = await new Promise((resolve) => socket.on('data', resolve))
    socket.destroy()
    assert.equal(answer.length, 24 + 128)
    assert.equal(answer.readBigUInt64LE(8), 7n)
    assert.equal(answer.readUInt16LE(6), 0)
  })
})

test('the examples of the web API work', async () => {
  const shells = (text) => [...text.matchAll(/^```sh\n(.*?)^```/gms)].map((match) => match[1]).filter((text) => text.startsWith('curl'))
  await withServer(async (client, server) => {
    const web = await serveWeb(`127.0.0.1:${server.port}`)
    try {
      const curl = (example) => execFileSync('sh', ['-c', example.replaceAll('curl ', `curl -sS --noproxy 127.0.0.1 -w '\\n' `).replaceAll(':7180', `:${web.port}`)], { encoding: 'utf8' }).trim().split('\n').map((line) => JSON.parse(line))
      const page = await read('docs/web.md')
      const [first, query] = shells(page)
      const [accounts, transfers, two] = curl(first)
      assert.deepEqual([...accounts.results, ...transfers.results].map((r) => r.status), ['Created', 'Created', 'Created'])
      const shown = JSON.parse(page.match(/^```json\n(.*?)^```/ms)[1])
      assert.deepEqual({ ...two, timestamp: shown.timestamp }, shown)
      assert.deepEqual(curl(query), [{ transfers: [], next: null }])
      await client.createAccounts([{ id: 10, ledger: 840, code: 1 }, { id: 11, ledger: 840, code: 2 }])
      const [paid, alice] = curl(shells(await read('README.md'))[0])
      assert.deepEqual([paid.results[0].status, alice.credits_posted], ['Created', '2500'])
      const status = JSON.parse([...page.matchAll(/^```json\n(.*?)^```/gms)].at(-1)[1])
      const real = await (await fetch(`${web.url}/v1/status`)).json()
      assert.deepEqual(Object.keys(status.servers[0]), Object.keys(real.servers[0]))
    } finally {
      await web.stop('SIGKILL')
    }
  })
})

test('links between the pages lead somewhere', async () => {
  const anchors = (text) => [...text.matchAll(/^#+ (.*)$/gm)].map(([, title]) => title.toLowerCase().replace(/[^\w\s-]/g, '').replace(/ /g, '-'))
  for (const page of PAGES) {
    for (const [, link] of (await read(page)).matchAll(/\]\(([^)]+)\)/g)) {
      if (link.startsWith('https:')) continue
      const [path, anchor] = link.split('#')
      const target = path === '' ? page : join(dirname(page), path)
      await access(new URL(`../../${target}`, import.meta.url)).catch(() => assert.fail(`${page} links to ${link}`))
      if (anchor !== undefined) assert.ok(anchors(await read(target)).includes(anchor), `${page} links to ${link}`)
    }
  }
})
