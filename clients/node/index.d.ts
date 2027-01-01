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
}

export interface Account extends Required<Omit<NewAccount, 'flags' | 'id' | 'userData128' | 'userData64'>> {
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
