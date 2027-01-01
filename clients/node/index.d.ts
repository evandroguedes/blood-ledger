/** Nanoseconds since 1970, or a `Date`. */
export type Time = Big | Date

/** Ids and amounts have 128 bits. Plain numbers are fine up to 2^53. */
export type Big = bigint | number

export const MAX_BATCH: 8190
/** As the amount of a post: everything that was reserved. */
export const POST_ALL: bigint

/** A new unique id. Ids made later are larger, which the ledger stores fastest. */
export function id(): bigint

export interface AccountFlags {
  /** This account succeeds or fails together with the next one in the batch. */
  linked?: boolean
  /** Refuse transfers that would take the account's debits past its credits. */
  debitsMustNotExceedCredits?: boolean
  /** Refuse transfers that would take the account's credits past its debits. */
  creditsMustNotExceedDebits?: boolean
  /** Keep the balances after every transfer, for `accountBalances`. Can't be turned on later. */
  history?: boolean
  /** Bring in an account that exists elsewhere, with its own `timestamp`. */
  imported?: boolean
  /** Refuse all transfers, except voiding what is pending. */
  closed?: boolean
}

export interface NewAccount {
  id: Big
  /** Which currency or asset. Money only moves between accounts of the same ledger. */
  ledger: number
  /** Your number for the kind of account. */
  code: number
  flags?: AccountFlags
  userData128?: Big
  userData64?: Big
  userData32?: number
  /** Only for an account with the flag `imported`. */
  timestamp?: Time
}

export interface Account extends Required<Omit<NewAccount, 'flags' | 'id' | 'userData128' | 'userData64' | 'timestamp'>> {
  id: bigint
  debitsPending: bigint
  debitsPosted: bigint
  creditsPending: bigint
  creditsPosted: bigint
  userData128: bigint
  userData64: bigint
  flags: Required<AccountFlags>
  /** When it was created, in nanoseconds since 1970. */
  timestamp: bigint
}

export interface TransferFlags {
  /** This transfer succeeds or fails together with the next one in the batch. */
  linked?: boolean
  /** Only reserve the amount, until another transfer posts or voids this one. */
  pending?: boolean
  /** Post the transfer `pendingId`: move its amount, or less, for good. */
  postPending?: boolean
  /** Cancel the transfer `pendingId`. */
  voidPending?: boolean
  /** Move at most `amount`, as much as the debit account's balance allows. */
  balancingDebit?: boolean
  /** Move at most `amount`, as much as the credit account's balance allows. */
  balancingCredit?: boolean
  /** Close the debit account. Needs `pending`. */
  closingDebit?: boolean
  /** Close the credit account. Needs `pending`. */
  closingCredit?: boolean
  /** Bring in a transfer that happened elsewhere, with its own `timestamp`. */
  imported?: boolean
}

export interface NewTransfer {
  /** Yours to choose. Sending the same transfer twice answers `Exists` and moves nothing. */
  id: Big
  debitAccountId?: Big
  creditAccountId?: Big
  amount?: Big
  pendingId?: Big
  ledger?: number
  /** Your number for why the money moves. */
  code?: number
  /** Seconds until a pending transfer expires. Zero means never. */
  timeout?: number
  flags?: TransferFlags
  userData128?: Big
  userData64?: Big
  userData32?: number
  /** Only for a transfer with the flag `imported`. */
  timestamp?: Time
}

export interface Transfer {
  id: bigint
  debitAccountId: bigint
  creditAccountId: bigint
  amount: bigint
  pendingId: bigint
  ledger: number
  code: number
  timeout: number
  flags: Required<TransferFlags>
  userData128: bigint
  userData64: bigint
  userData32: number
  /** When it was created, in nanoseconds since 1970. */
  timestamp: bigint
}

/** `Created`, `Exists`, or the reason why not. docs/reference.md lists them all. */
export interface Result {
  status: string
  timestamp: bigint
}

export type PendingStatus = 'None' | 'Pending' | 'Posted' | 'Voided' | 'Expired'

export interface Stats {
  accounts: number
  transfers: number
  clients: number
  uptimeNs: number
  busyNs: number
  requests: number
  refused: number
  batches: number
  events: number
  /** How many servers the cluster has. 1 for a ledger on its own. */
  servers: number
  /** Which of them answered, from 0. */
  server: number
  /**
   * 'joining' is a server that is new or took the place of another, and has not caught up yet.
   * 'healing' is one that is getting data from the others, because its own was damaged.
   * 'removed' is one that is not part of the cluster any more, and can be stopped.
   */
  role: 'leader' | 'follower' | 'candidate' | 'joining' | 'healing' | 'removed'
  /** The server that leads, as far as this one knows. */
  leader: number | null
  /** How many elections there have been. */
  term: number
  /** How many batches of the log have run on this server. */
  log: number
  /** For the leader: how many batches the slowest of the others has yet to confirm. */
  lag: number
}

export interface BalanceFilter {
  /** The first and the last time that count. */
  timestampMin?: Time
  timestampMax?: Time
  /** The most to answer. 100 when left out. */
  limit?: number
  /** Newest first, instead of oldest first. */
  reversed?: boolean
}

/** What to look for. What is zero or left out doesn't matter, and all the rest must be the same. */
export interface QueryFilter extends BalanceFilter {
  userData128?: Big
  userData64?: Big
  userData32?: number
  ledger?: number
  code?: number
}

export interface Balances {
  debitsPending: bigint
  debitsPosted: bigint
  creditsPending: bigint
  creditsPosted: bigint
}

/** What an account had after one of its transfers was made or expired, and when that was. */
export interface AccountBalance extends Balances {
  timestamp: bigint
}

export interface ChangedAccount {
  id: bigint
  userData128: bigint
  userData64: bigint
  userData32: number
  code: number
  /** When it was created. */
  timestamp: bigint
  /** What it had right after the change. Only accounts with the flag `history` have this. */
  balance?: Balances
}

/** Something that happened in the ledger. */
export interface Change {
  /** What the transfer did. `TwoPhaseExpired` is a pending transfer whose time was up. */
  kind: 'SinglePhase' | 'TwoPhasePending' | 'TwoPhasePosted' | 'TwoPhaseVoided' | 'TwoPhaseExpired'
  /** When. Every change has another one, and later changes have larger ones. */
  timestamp: bigint
  transfer: Transfer
  debitAccount: ChangedAccount
  creditAccount: ChangedAccount
}

export class LedgerError extends Error {
  /** `NoAnswer`, `Closed`, `BadAnswer`, or what the server said, such as `DiskFailed`. */
  status: string
}

/**
 * Talks to a server over one connection, which it opens when needed and opens again when it breaks.
 * Calls can overlap: there is no need to wait for one before the next.
 *
 * For a cluster, give the addresses of all its servers, as a list or with commas in between. The
 * client finds the one that leads, and the next one when the lead changes hands.
 */
export interface Server {
  /** Its number, which no other server of the cluster ever had. */
  server: number
  address: string
  /** Whether it counts for a majority. A new one does once it has caught up. */
  voter: boolean
}

export class Client {
  constructor(address?: string | string[], options?: { timeout?: number })
  createAccounts(accounts: NewAccount[]): Promise<Result[]>
  createTransfers(transfers: NewTransfer[]): Promise<Result[]>
  /** Leaves out ids that do not exist. */
  lookupAccounts(ids: Big[]): Promise<Account[]>
  /** Leaves out ids that do not exist. */
  lookupTransfers(ids: Big[]): Promise<Transfer[]>
  /** One status for each id: `undefined` for a transfer that does not exist. */
  pendingStatuses(ids: Big[]): Promise<(PendingStatus | undefined)[]>
  /** Newest first. For the next page, pass the last `timestamp` you got as `before`. */
  accountTransfers(accountId: Big, options?: { limit?: number; before?: Big }): Promise<Transfer[]>
  /** Oldest first. */
  listAccounts(options?: { limit?: number; skip?: number }): Promise<Account[]>
  /**
   * The accounts that fit, oldest first. For the next page, pass the last `timestamp` you got, plus
   * one, as `timestampMin`. Fast with any of the `userData` fields. With none of them, the server
   * reads everything between the two timestamps.
   */
  queryAccounts(filter?: QueryFilter): Promise<Account[]>
  /** The transfers that fit, oldest first. See `queryAccounts`. */
  queryTransfers(filter?: QueryFilter): Promise<Transfer[]>
  /**
   * What an account with the flag `history` had after each of its transfers was made or expired,
   * oldest first. For what it had at some time: `{ timestampMax: time, limit: 1, reversed: true }`.
   */
  accountBalances(accountId: Big, options?: BalanceFilter): Promise<AccountBalance[]>
  /**
   * What happened after the change at `after`, oldest first, and up to 2620 at a time. For the next
   * ones, pass the last `timestamp` you got. None means that nothing else has happened yet.
   */
  changes(options?: { after?: Time; limit?: number }): Promise<Change[]>
  /**
   * Everything that happened after `after`, and then everything that happens, until you leave the
   * loop or close the client. When there is nothing new, it asks again after `interval` milliseconds.
   */
  followChanges(options?: { after?: Time; interval?: number }): AsyncGenerator<Change, void, void>
  stats(): Promise<Stats>
  /** The servers of the cluster. */
  servers(): Promise<Server[]>
  /**
   * Adds a server to the cluster, which will listen at `address`, and answers its number. `tiger-blood
   * join` does this and makes the new server's directory too.
   */
  addServer(address: string): Promise<{ server: number; servers: Server[] }>
  /** Removes a server from the cluster for good, and answers who is left. */
  removeServer(server: number): Promise<Server[]>
  close(): void
}
