// Client for a blood-ledger server. The protocol is described in docs/protocol.md.
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { crc32 } from 'node:zlib'

const MAGIC = 0x31474c42 // "BLG1"
const HEADER = 24
const RECORD = 128
export const MAX_BATCH = 8190

/** As the amount of a post: everything that was reserved. */
export const POST_ALL = (1n << 128n) - 1n

const OPERATIONS = { createAccounts: 1, createTransfers: 2, lookupAccounts: 3, lookupTransfers: 4, accountTransfers: 5, pendingStatuses: 6, listAccounts: 7, stats: 8 }
const STATUSES = ['Ok', 'BadFrame', 'BadRequest', 'TooManyClients', 'Full', 'DiskFailed', 'Damaged']
const PENDING = [undefined, 'None', 'Pending', 'Posted', 'Voided', 'Expired']

// The same numbers as TigerBeetle's.
const ACCOUNT_STATUS = {
  0xffffffff: 'Created', 1: 'LinkedEventFailed', 2: 'LinkedEventChainOpen', 3: 'TimestampMustBeZero', 6: 'IdMustNotBeZero',
  7: 'IdMustNotBeIntMax', 8: 'FlagsAreMutuallyExclusive', 9: 'DebitsPendingMustBeZero', 10: 'DebitsPostedMustBeZero',
  11: 'CreditsPendingMustBeZero', 12: 'CreditsPostedMustBeZero', 13: 'LedgerMustNotBeZero', 14: 'CodeMustNotBeZero',
  15: 'ExistsWithDifferentFlags', 16: 'ExistsWithDifferentUserData128', 17: 'ExistsWithDifferentUserData64',
  18: 'ExistsWithDifferentUserData32', 19: 'ExistsWithDifferentLedger', 20: 'ExistsWithDifferentCode', 21: 'Exists',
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
  52: 'OverflowsCredits', 53: 'OverflowsTimeout', 54: 'ExceedsCredits', 55: 'ExceedsDebits', 64: 'ClosingTransferMustBePending',
  65: 'DebitAccountAlreadyClosed', 66: 'CreditAccountAlreadyClosed', 67: 'ExistsWithDifferentLedger', 68: 'IdAlreadyFailed',
}

const ACCOUNT_FLAGS = { linked: 1, debitsMustNotExceedCredits: 2, creditsMustNotExceedDebits: 4, closed: 32 }
const TRANSFER_FLAGS = { linked: 1, pending: 2, postPending: 4, voidPending: 8, balancingDebit: 16, balancingCredit: 32, closingDebit: 64, closingCredit: 128 }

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
  #host
  #port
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

  /**
   * @param {string} address such as `127.0.0.1:7171`
   * @param {{ timeout?: number }} options how many milliseconds a request may take
   */
  constructor(address = '127.0.0.1:7171', { timeout = 30_000 } = {}) {
    const colon = address.lastIndexOf(':')
    this.#host = address.slice(0, colon).replace(/^\[|\]$/g, '')
    this.#port = Number(address.slice(colon + 1))
    if (colon < 1 || !Number.isInteger(this.#port)) throw new TypeError(`not an address: ${address}`)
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

  async stats() {
    const body = await this.#ask('stats', Buffer.alloc(0))
    const names = ['accounts', 'transfers', 'clients', 'uptimeNs', 'busyNs', 'requests', 'refused', 'batches', 'events']
    return Object.fromEntries(names.map((name, i) => [name, Number(body.readBigUInt64LE(i * 8))]))
  }

  /** Hangs up. Requests that still wait for an answer fail with `Closed`. */
  close() {
    this.#closed = true
    clearTimeout(this.#retry)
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
        reject(new LedgerError('NoAnswer', `no answer from ${this.#host}:${this.#port}; ask again to find out what happened`))
      }, this.#timeout)
      this.#waiting.set(id, { frame, resolve, reject, timer })
      if (this.#ready) this.#socket.write(frame)
      else if (!this.#socket && !this.#retry) this.#connect()
    })
  }

  #connect() {
    this.#retry = null
    const socket = net.connect({ host: this.#host, port: this.#port, noDelay: true })
    this.#socket = socket
    socket.on('connect', () => {
      this.#ready = true
      // Whatever has no answer yet goes (again), in the same order. Ids make that harmless.
      for (const { frame } of this.#waiting.values()) socket.write(frame)
    })
    socket.on('data', (chunk) => {
      this.#pause = 10
      this.#receive(chunk)
    })
    socket.on('error', () => {}) // 'close' follows
    socket.on('close', () => {
      this.#socket = null
      this.#ready = false
      this.#chunks = []
      this.#size = 0
      if (this.#closed || this.#waiting.size === 0) return
      this.#retry = setTimeout(() => this.#connect(), this.#pause)
      this.#pause = Math.min(this.#pause * 2, 1000)
    })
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
    this.#waiting.delete(id)
    clearTimeout(request.timer)
    if (status === 'Ok') request.resolve(body)
    else request.reject(new LedgerError(status))
  }

  #failAll(error) {
    for (const { reject, timer } of this.#waiting.values()) {
      clearTimeout(timer)
      reject(error)
    }
    this.#waiting.clear()
  }
}

// --- Bodies ---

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

// Balances and timestamps are the ledger's, so there is nothing to send for them.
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
