// Client for a tiger-blood server. The protocol is described in docs/protocol.md.
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { crc32 } from 'node:zlib'

const MAGIC = 0x31474c42 // "BLG1"
const HEADER = 24
const RECORD = 128
export const MAX_BATCH = 8190

/** As the amount of a post: everything that was reserved. */
export const POST_ALL = (1n << 128n) - 1n

const OPERATIONS = { createAccounts: 1, createTransfers: 2, lookupAccounts: 3, lookupTransfers: 4, accountTransfers: 5, pendingStatuses: 6, listAccounts: 7, stats: 8, servers: 9, addServer: 10, removeServer: 11, queryAccounts: 12, queryTransfers: 13, accountBalances: 14, changes: 15 }
const STATUSES = ['Ok', 'BadFrame', 'BadRequest', 'TooManyClients', 'Full', 'DiskFailed', 'Damaged', 'NotLeader', 'NotPossible']
const ROLES = ['follower', 'candidate', 'leader', 'joining', 'healing', 'removed']
/** How long a client of a cluster waits for one server before it tries another, in milliseconds. */
const PATIENCE = 5000
/** How often it asks the cluster, while it works with it, which servers there are now, in milliseconds. */
const LEARN = 10_000
const PENDING = [undefined, 'None', 'Pending', 'Posted', 'Voided', 'Expired']

// The same numbers as TigerBeetle's.
const ACCOUNT_STATUS = {
  0xffffffff: 'Created', 1: 'LinkedEventFailed', 2: 'LinkedEventChainOpen', 3: 'TimestampMustBeZero', 6: 'IdMustNotBeZero',
  7: 'IdMustNotBeIntMax', 8: 'FlagsAreMutuallyExclusive', 9: 'DebitsPendingMustBeZero', 10: 'DebitsPostedMustBeZero',
  11: 'CreditsPendingMustBeZero', 12: 'CreditsPostedMustBeZero', 13: 'LedgerMustNotBeZero', 14: 'CodeMustNotBeZero',
  15: 'ExistsWithDifferentFlags', 16: 'ExistsWithDifferentUserData128', 17: 'ExistsWithDifferentUserData64',
  18: 'ExistsWithDifferentUserData32', 19: 'ExistsWithDifferentLedger', 20: 'ExistsWithDifferentCode', 21: 'Exists',
  22: 'ImportedEventExpected', 23: 'ImportedEventNotExpected', 24: 'ImportedEventTimestampOutOfRange',
  25: 'ImportedEventTimestampMustNotAdvance', 26: 'ImportedEventTimestampMustNotRegress',
}
const TRANSFER_STATUS = {
  0xffffffff: 'Created', 1: 'LinkedEventFailed', 2: 'LinkedEventChainOpen', 3: 'TimestampMustBeZero', 5: 'IdMustNotBeZero',
  6: 'IdMustNotBeIntMax', 7: 'FlagsAreMutuallyExclusive', 8: 'DebitAccountIdMustNotBeZero', 9: 'DebitAccountIdMustNotBeIntMax',
  10: 'CreditAccountIdMustNotBeZero', 11: 'CreditAccountIdMustNotBeIntMax', 12: 'AccountsMustBeDifferent', 13: 'PendingIdMustBeZero',
  14: 'PendingIdMustNotBeZero', 15: 'PendingIdMustNotBeIntMax', 16: 'PendingIdMustBeDifferent', 17: 'TimeoutReservedForPendingTransfer',
  19: 'LedgerMustNotBeZero', 20: 'CodeMustNotBeZero', 21: 'DebitAccountNotFound', 22: 'CreditAccountNotFound',
  23: 'AccountsMustHaveTheSameLedger', 24: 'TransferMustHaveTheSameLedgerAsAccounts', 25: 'PendingTransferNotFound',
  26: 'PendingTransferNotPending', 27: 'PendingTransferHasDifferentDebitAccountId', 28: 'PendingTransferHasDifferentCreditAccountId',
  29: 'PendingTransferHasDifferentLedger', 30: 'PendingTransferHasDifferentCode', 31: 'ExceedsPendingTransferAmount',
  32: 'PendingTransferHasDifferentAmount', 33: 'PendingTransferAlreadyPosted', 34: 'PendingTransferAlreadyVoided',
  35: 'PendingTransferExpired', 36: 'ExistsWithDifferentFlags', 37: 'ExistsWithDifferentDebitAccountId',
  38: 'ExistsWithDifferentCreditAccountId', 39: 'ExistsWithDifferentAmount', 40: 'ExistsWithDifferentPendingId',
  41: 'ExistsWithDifferentUserData128', 42: 'ExistsWithDifferentUserData64', 43: 'ExistsWithDifferentUserData32',
  44: 'ExistsWithDifferentTimeout', 45: 'ExistsWithDifferentCode', 46: 'Exists', 47: 'OverflowsDebitsPending',
  48: 'OverflowsCreditsPending', 49: 'OverflowsDebitsPosted', 50: 'OverflowsCreditsPosted', 51: 'OverflowsDebits',
  52: 'OverflowsCredits', 53: 'OverflowsTimeout', 54: 'ExceedsCredits', 55: 'ExceedsDebits', 56: 'ImportedEventExpected',
  57: 'ImportedEventNotExpected', 58: 'ImportedEventTimestampOutOfRange', 59: 'ImportedEventTimestampMustNotAdvance',
  60: 'ImportedEventTimestampMustNotRegress', 61: 'ImportedEventTimestampMustPostdateDebitAccount',
  62: 'ImportedEventTimestampMustPostdateCreditAccount', 63: 'ImportedEventTimeoutMustBeZero', 64: 'ClosingTransferMustBePending',
  65: 'DebitAccountAlreadyClosed', 66: 'CreditAccountAlreadyClosed', 67: 'ExistsWithDifferentLedger', 68: 'IdAlreadyFailed',
}

const ACCOUNT_FLAGS = { linked: 1, debitsMustNotExceedCredits: 2, creditsMustNotExceedDebits: 4, history: 8, imported: 16, closed: 32 }
const TRANSFER_FLAGS = { linked: 1, pending: 2, postPending: 4, voidPending: 8, balancingDebit: 16, balancingCredit: 32, closingDebit: 64, closingCredit: 128, imported: 256 }
const CHANGE = 16 + 3 * RECORD
const CHANGE_KINDS = ['SinglePhase', 'TwoPhasePending', 'TwoPhasePosted', 'TwoPhaseVoided', 'TwoPhaseExpired']
const QUERY_FIELDS = ['userData128', 'userData64', 'userData32', 'ledger', 'code', 'timestampMin', 'timestampMax', 'limit', 'reversed']
const BALANCE_FIELDS = ['timestampMin', 'timestampMax', 'limit', 'reversed']

/** The request failed. `status` is `NoAnswer`, `Closed`, `BadAnswer`, or what the server said. */
export class LedgerError extends Error {
  constructor(status, message = status) {
    super(message)
    this.name = 'LedgerError'
    this.status = status
  }
}

let lastTime = 0n
let lastRandom = 0n

/** A new unique id. Ids made later are larger, which the ledger stores fastest. */
export function id() {
  const now = BigInt(Date.now())
  if (now > lastTime) {
    lastTime = now
    // One bit is left free, so that counting up never spills into the time.
    lastRandom = BigInt('0x' + randomBytes(10).toString('hex')) >> 1n
  } else {
    lastRandom += 1n
  }
  return (lastTime << 80n) | lastRandom
}

export class Client {
  /** The servers, and which of them to ask. */
  #servers
  #current = 0
  /** The servers that it was told of at first, and when it last asked which there are now. */
  #given
  #learned = 0
  #timeout
  #socket = null
  #ready = false
  #closed = false
  #lastId = 0n
  /** Requests without an answer, by id, in the order they were made. */
  #waiting = new Map()
  /** What arrived and is not a whole frame yet. */
  #chunks = []
  #size = 0
  #pause = 10
  #retry = null
  /** Whether the next connection goes to the same server again, because it was just chosen. */
  #chosen = false
  #watch = null

  /**
   * @param {string | string[]} address such as `127.0.0.1:7171`, or the addresses of all servers of
   *   a cluster, as a list or with commas in between
   * @param {{ timeout?: number }} options how many milliseconds a request may take
   */
  constructor(address = '127.0.0.1:7171', { timeout = 30_000 } = {}) {
    const list = Array.isArray(address) ? address : address.split(',')
    this.#servers = list.map(parseAddress)
    if (this.#servers.length === 0) throw new TypeError('no address')
    this.#given = [...this.#servers]
    this.#timeout = timeout
  }

  async createAccounts(accounts) {
    const body = await this.#ask('createAccounts', records(accounts, writeAccount))
    return results(body, accounts.length, ACCOUNT_STATUS)
  }

  async createTransfers(transfers) {
    const body = await this.#ask('createTransfers', records(transfers, writeTransfer))
    return results(body, transfers.length, TRANSFER_STATUS)
  }

  async lookupAccounts(ids) {
    return items(await this.#ask('lookupAccounts', idList(ids)), RECORD, readAccount)
  }

  async lookupTransfers(ids) {
    return items(await this.#ask('lookupTransfers', idList(ids)), RECORD, readTransfer)
  }

  async pendingStatuses(ids) {
    return items(await this.#ask('pendingStatuses', idList(ids)), 4, (body, at) => PENDING[body.readUInt32LE(at)])
  }

  async accountTransfers(accountId, { limit = 100, before = 0n } = {}) {
    const body = Buffer.alloc(32)
    writeU128(body, 0, accountId)
    body.writeBigUInt64LE(BigInt(before), 16)
    body.writeBigUInt64LE(BigInt(limit), 24)
    return items(await this.#ask('accountTransfers', body), RECORD, readTransfer)
  }

  async listAccounts({ limit = 100, skip = 0 } = {}) {
    const body = Buffer.alloc(16)
    body.writeBigUInt64LE(BigInt(skip), 0)
    body.writeBigUInt64LE(BigInt(limit), 8)
    return items(await this.#ask('listAccounts', body), RECORD, readAccount)
  }

  async queryAccounts(filter = {}) {
    return this.#query('queryAccounts', filter, readAccount)
  }

  async queryTransfers(filter = {}) {
    return this.#query('queryTransfers', filter, readTransfer)
  }

  #query(operation, filter, read) {
    return this.#inParts(operation, filter, QUERY_FIELDS, RECORD, read, (f, min, max, limit) => {
      const body = Buffer.alloc(64)
      writeU128(body, 0, f.userData128 ?? 0n)
      body.writeBigUInt64LE(BigInt(f.userData64 ?? 0n), 16)
      body.writeUInt32LE(f.userData32 ?? 0, 24)
      body.writeUInt32LE(f.ledger ?? 0, 28)
      body.writeUInt16LE(f.code ?? 0, 32)
      body.writeUInt16LE(f.reversed ? 1 : 0, 34)
      body.writeBigUInt64LE(min, 40)
      body.writeBigUInt64LE(max, 48)
      body.writeBigUInt64LE(BigInt(limit), 56)
      return body
    })
  }

  async accountBalances(accountId, options = {}) {
    return this.#inParts('accountBalances', options, BALANCE_FIELDS, 72, readBalance, (f, min, max, limit) => {
      const body = Buffer.alloc(48)
      writeU128(body, 0, accountId)
      body.writeBigUInt64LE(min, 16)
      body.writeBigUInt64LE(max, 24)
      body.writeBigUInt64LE(BigInt(limit), 32)
      body.writeBigUInt64LE(f.reversed ? 1n : 0n, 40)
      return body
    })
  }

  /** The server looks at so much for one request and then says where to go on. */
  async #inParts(operation, filter, fields, size, read, write) {
    for (const name in filter) if (!fields.includes(name)) throw new TypeError(`no such field: ${name}`)
    const limit = filter.limit ?? 100
    let min = nanoseconds(filter.timestampMin ?? 0n)
    let max = nanoseconds(filter.timestampMax ?? 0n)
    const found = []
    while (found.length < limit) {
      const body = await this.#ask(operation, write(filter, min, max, limit - found.length))
      for (const item of items(body.subarray(8), size, read)) found.push(item)
      const next = body.readBigUInt64LE(0)
      if (next === 0n) break
      if (filter.reversed) max = next
      else min = next
    }
    return found
  }

  async changes({ after = 0n, limit = 1000 } = {}) {
    const body = Buffer.alloc(16)
    body.writeBigUInt64LE(nanoseconds(after), 0)
    body.writeBigUInt64LE(BigInt(limit), 8)
    return items(await this.#ask('changes', body), CHANGE, readChange)
  }

  async *followChanges({ after = 0n, interval = 500 } = {}) {
    while (!this.#closed) {
      const changes = await this.changes({ after }).catch((error) => {
        if (this.#closed) return []
        throw error
      })
      for (const change of changes) {
        yield change
        after = change.timestamp
      }
      if (changes.length === 0 && !this.#closed) await new Promise((resolve) => setTimeout(resolve, interval))
    }
  }

  async stats() {
    const body = await this.#ask('stats', Buffer.alloc(0))
    const names = ['accounts', 'transfers', 'clients', 'uptimeNs', 'busyNs', 'requests', 'refused', 'batches', 'events', 'servers', 'server', 'role', 'leader', 'term', 'log', 'lag']
    // A server from before there were clusters says less: it is a ledger on its own.
    const alone = { servers: 1, server: 0, role: 2, leader: 0, term: 0, log: 0, lag: 0 }
    const stats = Object.fromEntries(names.map((name, i) => [name, i * 8 < body.length ? Number(body.readBigUInt64LE(i * 8)) : alone[name]]))
    stats.role = ROLES[stats.role] ?? 'follower'
    // The largest number there is stands for nobody.
    if (stats.leader > Number.MAX_SAFE_INTEGER) stats.leader = null
    return stats
  }

  async servers() {
    return readServers(await this.#ask('servers', Buffer.alloc(0)))
  }

  async addServer(address) {
    const body = await this.#ask('addServer', Buffer.from(address))
    return { server: Number(body.readBigUInt64LE(16)), servers: readServers(body) }
  }

  async removeServer(server) {
    const body = Buffer.alloc(8)
    body.writeBigUInt64LE(BigInt(server))
    return readServers(await this.#ask('removeServer', body))
  }

  /** Hangs up. Requests that still wait for an answer fail with `Closed`. */
  close() {
    this.#closed = true
    clearTimeout(this.#retry)
    clearTimeout(this.#watch)
    this.#socket?.destroy()
    this.#failAll(new LedgerError('Closed', 'the client was closed'))
  }

  #ask(operation, body) {
    if (this.#closed) return Promise.reject(new LedgerError('Closed', 'the client was closed'))
    const id = ++this.#lastId
    const frame = Buffer.allocUnsafe(HEADER + body.length)
    frame.writeUInt32LE(MAGIC, 0)
    frame.writeUInt16LE(OPERATIONS[operation], 4)
    frame.writeUInt16LE(0, 6)
    frame.writeBigUInt64LE(id, 8)
    frame.writeUInt32LE(body.length, 16)
    frame.writeUInt32LE(crc32(body, crc32(frame.subarray(0, 20))), 20)
    body.copy(frame, HEADER)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(id)
        reject(new LedgerError('NoAnswer', `no answer from ${this.#servers.map((server) => server.text).join(', ')}; ask again to find out what happened`))
      }, this.#timeout)
      this.#waiting.set(id, { frame, resolve, reject, timer })
      if (this.#ready) this.#socket.write(frame)
      else if (!this.#socket && !this.#retry) this.#connect()
    })
  }

  #connect() {
    this.#retry = null
    const { host, port } = this.#servers[this.#current]
    const socket = net.connect({ host, port, noDelay: true })
    this.#socket = socket
    this.#chosen = false
    this.#bePatient()
    socket.on('connect', () => {
      this.#ready = true
      // Whatever has no answer yet goes (again), in the same order. Ids make that harmless.
      for (const { frame } of this.#waiting.values()) socket.write(frame)
    })
    socket.on('data', (chunk) => {
      this.#bePatient()
      this.#receive(chunk)
    })
    socket.on('error', () => {}) // 'close' follows
    socket.on('close', () => {
      clearTimeout(this.#watch)
      this.#socket = null
      this.#ready = false
      this.#chunks = []
      this.#size = 0
      if (this.#closed || this.#waiting.size === 0) return
      if (this.#chosen) {
        // The server that was asked said who leads: no reason to wait.
        this.#retry = setTimeout(() => this.#connect(), 0)
        return
      }
      // Another server may answer, or know who leads.
      this.#current = (this.#current + 1) % this.#servers.length
      this.#retry = setTimeout(() => this.#connect(), this.#pause)
      // A cluster needs a moment to elect a leader, not longer.
      this.#pause = Math.min(this.#pause * 2, this.#servers.length > 1 ? 200 : 1000)
    })
  }

  /** With other servers to turn to, none gets to keep the client waiting for long. */
  #bePatient() {
    clearTimeout(this.#watch)
    if (this.#servers.length > 1) this.#watch = setTimeout(() => this.#socket?.destroy(), PATIENCE)
  }

  /** Turns to the server that leads the cluster, which the one that was asked may have named. */
  #followLeader(body) {
    if (!this.#ready) return // on its way already
    this.#ready = false
    const address = body.toString()
    let leader = this.#servers.findIndex((server) => server.text === address)
    // It may be one that was added to the cluster since.
    if (leader < 0 && address) leader = this.#servers.push(parseAddress(address)) - 1
    if (leader >= 0 && leader !== this.#current) {
      this.#current = leader
      this.#chosen = true
    }
    this.#socket.destroy()
  }

  #receive(chunk) {
    this.#chunks.push(chunk)
    this.#size += chunk.length
    while (this.#size >= HEADER) {
      if (this.#chunks[0].length < HEADER) this.#chunks = [Buffer.concat(this.#chunks)]
      const length = HEADER + this.#chunks[0].readUInt32LE(16)
      if (this.#size < length) return
      const all = this.#chunks.length === 1 ? this.#chunks[0] : Buffer.concat(this.#chunks)
      this.#size -= length
      this.#chunks = this.#size > 0 ? [all.subarray(length)] : []
      this.#answer(all.subarray(0, length))
    }
  }

  #answer(frame) {
    const body = frame.subarray(HEADER)
    if (frame.readUInt32LE(0) !== MAGIC || frame.readUInt32LE(20) !== crc32(body, crc32(frame.subarray(0, 20)))) {
      this.#socket.destroy() // and ask again
      return
    }
    const id = frame.readBigUInt64LE(8)
    const status = STATUSES[frame.readUInt16LE(6)] ?? 'Unknown'
    // Zero is for all: the server is about to hang up.
    if (id === 0n) return this.#failAll(new LedgerError(status))
    const request = this.#waiting.get(id)
    if (!request) return // it came too late
    // Nothing was changed, and the request goes to the leader instead.
    if (status === 'NotLeader') return this.#followLeader(body)
    this.#pause = 10
    this.#waiting.delete(id)
    clearTimeout(request.timer)
    this.#learn()
    if (status === 'Ok') request.resolve(body)
    else request.reject(new LedgerError(status))
  }

  /** So that the client still finds the cluster when all servers that it was told of at first are gone. */
  #learn() {
    if (this.#given.length < 2 || Date.now() < this.#learned + LEARN) return
    this.#learned = Date.now()
    this.servers().then((servers) => {
      const here = this.#servers[this.#current]
      const known = [...this.#given]
      for (const server of [...servers.filter((s) => s.address).map((s) => parseAddress(s.address)), here]) {
        if (!known.some((one) => one.text === server.text)) known.push(server)
      }
      this.#servers = known
      this.#current = known.findIndex((one) => one.text === here.text)
    }, () => {}) // it was only to be sure
  }

  #failAll(error) {
    for (const { reject, timer } of this.#waiting.values()) {
      clearTimeout(timer)
      reject(error)
    }
    this.#waiting.clear()
  }
}

function parseAddress(text) {
  const one = text.trim()
  const colon = one.lastIndexOf(':')
  const port = Number(one.slice(colon + 1))
  if (colon < 1 || !Number.isInteger(port)) throw new TypeError(`not an address: ${one}`)
  return { host: one.slice(0, colon).replace(/^\[|\]$/g, ''), port, text: one }
}

// --- Bodies ---

/** The list of a cluster's servers, which follows three numbers. */
function readServers(body) {
  return items(body.subarray(24), RECORD, (b, at) => ({
    server: Number(b.readBigUInt64LE(at)),
    address: b.toString('utf8', at + 32, at + 32 + Number(b.readBigUInt64LE(at + 24))),
    voter: b.readBigUInt64LE(at + 8) === 1n,
  }))
}

function records(list, write) {
  if (list.length > MAX_BATCH) throw new RangeError(`at most ${MAX_BATCH} events in one call`)
  const body = Buffer.alloc(list.length * RECORD)
  list.forEach((item, i) => write(body, i * RECORD, item))
  return body
}

function idList(ids) {
  if (ids.length > MAX_BATCH) throw new RangeError(`at most ${MAX_BATCH} ids in one call`)
  const body = Buffer.alloc(ids.length * 16)
  ids.forEach((id, i) => writeU128(body, i * 16, id))
  return body
}

function items(body, size, read) {
  return Array.from({ length: body.length / size }, (_, i) => read(body, i * size))
}

function results(body, count, statuses) {
  if (body.length !== count * 16) throw new LedgerError('BadAnswer')
  return items(body, 16, (b, at) => ({ status: statuses[b.readUInt32LE(at + 8)] ?? 'Unknown', timestamp: b.readBigUInt64LE(at) }))
}

function writeU128(body, at, value) {
  const n = BigInt(value)
  if (n < 0n || n > POST_ALL) throw new RangeError(`not a 128-bit number: ${value}`)
  body.writeBigUInt64LE(n & 0xffffffffffffffffn, at)
  body.writeBigUInt64LE(n >> 64n, at + 8)
}

/** Timestamps are in nanoseconds since 1970. A `Date` will do too. */
function nanoseconds(time) {
  return time instanceof Date ? BigInt(time.getTime()) * 1_000_000n : BigInt(time)
}

function readU128(body, at) {
  return (body.readBigUInt64LE(at + 8) << 64n) | body.readBigUInt64LE(at)
}

function flagBits(flags, bits) {
  let sum = 0
  for (const name in flags) {
    if (!(name in bits)) throw new TypeError(`no such flag: ${name}`)
    if (flags[name]) sum |= bits[name]
  }
  return sum
}

function flagNames(sum, bits) {
  return Object.fromEntries(Object.entries(bits).map(([name, bit]) => [name, (sum & bit) !== 0]))
}

/** What accounts and transfers have in common, from byte 80 on. */
function writeTail(body, at, item, flags) {
  writeU128(body, at + 80, item.userData128 ?? 0n)
  body.writeBigUInt64LE(BigInt(item.userData64 ?? 0n), at + 96)
  body.writeUInt32LE(item.userData32 ?? 0, at + 104)
  body.writeUInt32LE(item.ledger ?? 0, at + 112)
  body.writeUInt16LE(item.code ?? 0, at + 116)
  body.writeUInt16LE(flagBits(item.flags, flags), at + 118)
  // The ledger gives every other event its timestamp.
  if (item.flags?.imported) body.writeBigUInt64LE(nanoseconds(item.timestamp ?? 0n), at + 120)
}

function readTail(body, at, flags) {
  return {
    userData128: readU128(body, at + 80),
    userData64: body.readBigUInt64LE(at + 96),
    userData32: body.readUInt32LE(at + 104),
    ledger: body.readUInt32LE(at + 112),
    code: body.readUInt16LE(at + 116),
    flags: flagNames(body.readUInt16LE(at + 118), flags),
    timestamp: body.readBigUInt64LE(at + 120),
  }
}

// Balances are the ledger's, so there is nothing to send for them.
function writeAccount(body, at, a) {
  writeU128(body, at, a.id)
  writeTail(body, at, a, ACCOUNT_FLAGS)
}

function readAccount(body, at) {
  return {
    id: readU128(body, at),
    debitsPending: readU128(body, at + 16),
    debitsPosted: readU128(body, at + 32),
    creditsPending: readU128(body, at + 48),
    creditsPosted: readU128(body, at + 64),
    ...readTail(body, at, ACCOUNT_FLAGS),
  }
}

function writeTransfer(body, at, t) {
  writeU128(body, at, t.id)
  writeU128(body, at + 16, t.debitAccountId ?? 0n)
  writeU128(body, at + 32, t.creditAccountId ?? 0n)
  writeU128(body, at + 48, t.amount ?? 0n)
  writeU128(body, at + 64, t.pendingId ?? 0n)
  body.writeUInt32LE(t.timeout ?? 0, at + 108)
  writeTail(body, at, t, TRANSFER_FLAGS)
}

function readTransfer(body, at) {
  return {
    id: readU128(body, at),
    debitAccountId: readU128(body, at + 16),
    creditAccountId: readU128(body, at + 32),
    amount: readU128(body, at + 48),
    pendingId: readU128(body, at + 64),
    timeout: body.readUInt32LE(at + 108),
    ...readTail(body, at, TRANSFER_FLAGS),
  }
}

function readBalance(body, at) {
  return {
    timestamp: body.readBigUInt64LE(at),
    debitsPending: readU128(body, at + 8),
    debitsPosted: readU128(body, at + 24),
    creditsPending: readU128(body, at + 40),
    creditsPosted: readU128(body, at + 56),
  }
}

function readChange(body, at) {
  const known = body.readUInt32LE(at + 12)
  const party = (from, bit) => {
    const { id, debitsPending, debitsPosted, creditsPending, creditsPosted, userData128, userData64, userData32, code, timestamp } = readAccount(body, from)
    const balance = known & bit ? { debitsPending, debitsPosted, creditsPending, creditsPosted } : undefined
    return { id, userData128, userData64, userData32, code, timestamp, balance }
  }
  return {
    kind: CHANGE_KINDS[body.readUInt32LE(at + 8)] ?? 'Unknown',
    timestamp: body.readBigUInt64LE(at),
    transfer: readTransfer(body, at + 16),
    debitAccount: party(at + 16 + RECORD, 1),
    creditAccount: party(at + 16 + 2 * RECORD, 2),
  }
}
