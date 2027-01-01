package tigerblood

import (
	"encoding/binary"
	"time"
)

// Timestamp is a time in nanoseconds since 1970. The ledger gives every event another one.
type Timestamp uint64

// At is the timestamp of a [time.Time].
func At(t time.Time) Timestamp { return Timestamp(t.UnixNano()) }

// Time is the timestamp as a [time.Time], in UTC.
func (t Timestamp) Time() time.Time { return time.Unix(0, int64(t)).UTC() }

// AccountFlags can be combined with |.
type AccountFlags uint16

const (
	// AccountLinked makes this account succeed or fail together with the next one in the batch.
	AccountLinked AccountFlags = 1 << iota
	// AccountDebitsMustNotExceedCredits refuses transfers that would take the account's debits past its credits.
	AccountDebitsMustNotExceedCredits
	// AccountCreditsMustNotExceedDebits refuses transfers that would take the account's credits past its debits.
	AccountCreditsMustNotExceedDebits
	// AccountHistory keeps the balances after every transfer, for [Client.AccountBalances]. It can't be turned on later.
	AccountHistory
	// AccountImported brings in an account that exists elsewhere, with its own Timestamp.
	AccountImported
	// AccountClosed refuses all transfers, except voiding what is pending.
	AccountClosed
)

// Has says whether all of these flags are set.
func (f AccountFlags) Has(flags AccountFlags) bool { return f&flags == flags }

// TransferFlags can be combined with |.
type TransferFlags uint16

const (
	// TransferLinked makes this transfer succeed or fail together with the next one in the batch.
	TransferLinked TransferFlags = 1 << iota
	// TransferPending only reserves the amount, until another transfer posts or voids this one.
	TransferPending
	// TransferPostPending posts the transfer PendingID: it moves its amount, or less, for good.
	TransferPostPending
	// TransferVoidPending cancels the transfer PendingID.
	TransferVoidPending
	// TransferBalancingDebit moves at most Amount, as much as the debit account's balance allows.
	TransferBalancingDebit
	// TransferBalancingCredit moves at most Amount, as much as the credit account's balance allows.
	TransferBalancingCredit
	// TransferClosingDebit closes the debit account. It needs TransferPending.
	TransferClosingDebit
	// TransferClosingCredit closes the credit account. It needs TransferPending.
	TransferClosingCredit
	// TransferImported brings in a transfer that happened elsewhere, with its own Timestamp.
	TransferImported
)

// Has says whether all of these flags are set.
func (f TransferFlags) Has(flags TransferFlags) bool { return f&flags == flags }

// Balances are the four totals of an account. Only transfers change them.
type Balances struct {
	DebitsPending  Uint128
	DebitsPosted   Uint128
	CreditsPending Uint128
	CreditsPosted  Uint128
}

// Account is an account of the ledger. To make one, leave out the Balances, which are the ledger's.
type Account struct {
	ID Uint128
	Balances
	UserData128 Uint128
	UserData64  uint64
	UserData32  uint32
	// Ledger is the currency or asset. Money only moves between accounts of the same ledger.
	Ledger uint32
	// Code is your number for the kind of account.
	Code  uint16
	Flags AccountFlags
	// Timestamp is when it was created. It is only sent with the flag AccountImported.
	Timestamp Timestamp
}

// Transfer is a movement of money from the debit account to the credit account.
type Transfer struct {
	// ID is yours to choose. Sending the same transfer twice answers [TransferExists] and moves nothing.
	ID              Uint128
	DebitAccountID  Uint128
	CreditAccountID Uint128
	Amount          Uint128
	PendingID       Uint128
	UserData128     Uint128
	UserData64      uint64
	UserData32      uint32
	// Timeout is the seconds until a pending transfer expires. Zero means never.
	Timeout uint32
	Ledger  uint32
	// Code is your number for why the money moves.
	Code  uint16
	Flags TransferFlags
	// Timestamp is when it was created. It is only sent with the flag TransferImported.
	Timestamp Timestamp
}

// AccountResult is what became of a new account.
type AccountResult struct {
	Status    AccountStatus
	Timestamp Timestamp
}

// TransferResult is what became of a new transfer.
type TransferResult struct {
	Status    TransferStatus
	Timestamp Timestamp
}

// PendingStatus says where a transfer stands.
type PendingStatus uint32

const (
	PendingNotFound PendingStatus = iota // there is no such transfer
	PendingNone                          // it was never pending
	PendingPending
	PendingPosted
	PendingVoided
	PendingExpired
)

func (s PendingStatus) String() string {
	return nameOf([]string{"NotFound", "None", "Pending", "Posted", "Voided", "Expired"}, s)
}

// Filter says what to look for. What is zero doesn't matter, and all the rest must be the same.
type Filter struct {
	UserData128 Uint128
	UserData64  uint64
	UserData32  uint32
	Ledger      uint32
	Code        uint16
	Range
}

// Range says which part of the answer you want.
type Range struct {
	// From and To are the first and the last timestamp that count. Zero means all.
	From, To Timestamp
	// Limit is the most to answer. 100 when it is zero.
	Limit int
	// Reversed is for newest first, instead of oldest first.
	Reversed bool
}

// AccountBalance is what an account had after one of its transfers was made or expired, and when that was.
type AccountBalance struct {
	Timestamp Timestamp
	Balances
}

// ChangeKind says what a transfer did.
type ChangeKind uint32

const (
	ChangeSinglePhase ChangeKind = iota
	ChangeTwoPhasePending
	ChangeTwoPhasePosted
	ChangeTwoPhaseVoided
	ChangeTwoPhaseExpired // a pending transfer whose time was up
)

func (k ChangeKind) String() string {
	return nameOf([]string{"SinglePhase", "TwoPhasePending", "TwoPhasePosted", "TwoPhaseVoided", "TwoPhaseExpired"}, k)
}

// Change is something that happened in the ledger.
type Change struct {
	Kind ChangeKind
	// Timestamp is when. Every change has another one, and later changes have larger ones.
	Timestamp     Timestamp
	Transfer      Transfer
	DebitAccount  ChangedAccount
	CreditAccount ChangedAccount
}

// ChangedAccount is one of the two accounts of a [Change].
type ChangedAccount struct {
	ID          Uint128
	UserData128 Uint128
	UserData64  uint64
	UserData32  uint32
	Code        uint16
	// Timestamp is when it was created.
	Timestamp Timestamp
	// Balances is what it had right after the change. Only accounts with the flag AccountHistory have
	// this, and it is nil for the others.
	Balances *Balances
}

// Role is what a server does in its cluster.
type Role uint64

const (
	RoleFollower Role = iota
	RoleCandidate
	RoleLeader
	RoleJoining // it is new or took the place of another, and has not caught up yet
	RoleHealing // it gets data from the others, because its own was damaged
	RoleRemoved // it is not part of the cluster any more, and can be stopped
)

func (r Role) String() string {
	return nameOf([]string{"follower", "candidate", "leader", "joining", "healing", "removed"}, r)
}

// NoLeader is the Leader in [Stats] when the server knows of none.
const NoLeader = ^uint64(0)

// Stats are a server's totals since it started. Those from Servers on are about its cluster.
type Stats struct {
	Accounts, Transfers uint64
	// Clients is how many are connected now.
	Clients         uint64
	Uptime          time.Duration
	Busy            time.Duration
	Requests        uint64
	Refused         uint64
	Batches, Events uint64
	// Servers is how many servers the cluster has. 1 for a ledger on its own.
	Servers uint64
	// Server is which of them answered, from 0.
	Server uint64
	Role   Role
	// Leader is the server that leads, as far as this one knows, or [NoLeader].
	Leader uint64
	// Term is how many elections there have been.
	Term uint64
	// Log is how many batches of the log have run on this server.
	Log uint64
	// Lag is, for the leader, how many batches the slowest of the others has yet to confirm.
	Lag uint64
}

// Server is one server of a cluster.
type Server struct {
	// Number is one that no other server of the cluster ever had.
	Number  uint64
	Address string
	// Voter says whether it counts for a majority. A new one does once it has caught up.
	Voter bool
}

func nameOf[N ~uint32 | ~uint64](names []string, n N) string {
	if uint64(n) < uint64(len(names)) {
		return names[n]
	}
	return "Unknown"
}

// --- On the wire (docs/protocol.md) ---

const (
	recordSize  = 128
	idSize      = 16
	balanceSize = 72
	changeSize  = 16 + 3*recordSize
)

var le = binary.LittleEndian

func putU128(b []byte, n Uint128) {
	le.PutUint64(b, n.Lo)
	le.PutUint64(b[8:], n.Hi)
}

func getU128(b []byte) Uint128 { return Uint128{Lo: le.Uint64(b), Hi: le.Uint64(b[8:])} }

// numbers is a body of numbers of 8 bytes.
func numbers(all ...uint64) []byte {
	b := make([]byte, 0, 8*len(all))
	for _, n := range all {
		b = le.AppendUint64(b, n)
	}
	return b
}

func writeAll[T any](items []T, size int, write func([]byte, *T)) []byte {
	b := make([]byte, len(items)*size)
	for i := range items {
		write(b[i*size:], &items[i])
	}
	return b
}

func readAll[T any](b []byte, size int, read func([]byte) T) []T {
	items := make([]T, len(b)/size)
	for i := range items {
		items[i] = read(b[i*size:])
	}
	return items
}

func writeID(b []byte, id *Uint128) { putU128(b, *id) }

func writeAccount(b []byte, a *Account) {
	// Balances are the ledger's, so there is nothing to send for them.
	putU128(b, a.ID)
	putU128(b[80:], a.UserData128)
	le.PutUint64(b[96:], a.UserData64)
	le.PutUint32(b[104:], a.UserData32)
	le.PutUint32(b[112:], a.Ledger)
	le.PutUint16(b[116:], a.Code)
	le.PutUint16(b[118:], uint16(a.Flags))
	// The ledger gives every other event its timestamp.
	if a.Flags.Has(AccountImported) {
		le.PutUint64(b[120:], uint64(a.Timestamp))
	}
}

func readAccount(b []byte) Account {
	return Account{
		ID:          getU128(b),
		Balances:    readBalances(b[16:]),
		UserData128: getU128(b[80:]),
		UserData64:  le.Uint64(b[96:]),
		UserData32:  le.Uint32(b[104:]),
		Ledger:      le.Uint32(b[112:]),
		Code:        le.Uint16(b[116:]),
		Flags:       AccountFlags(le.Uint16(b[118:])),
		Timestamp:   Timestamp(le.Uint64(b[120:])),
	}
}

func readBalances(b []byte) Balances {
	return Balances{DebitsPending: getU128(b), DebitsPosted: getU128(b[16:]), CreditsPending: getU128(b[32:]), CreditsPosted: getU128(b[48:])}
}

func writeTransfer(b []byte, t *Transfer) {
	putU128(b, t.ID)
	putU128(b[16:], t.DebitAccountID)
	putU128(b[32:], t.CreditAccountID)
	putU128(b[48:], t.Amount)
	putU128(b[64:], t.PendingID)
	putU128(b[80:], t.UserData128)
	le.PutUint64(b[96:], t.UserData64)
	le.PutUint32(b[104:], t.UserData32)
	le.PutUint32(b[108:], t.Timeout)
	le.PutUint32(b[112:], t.Ledger)
	le.PutUint16(b[116:], t.Code)
	le.PutUint16(b[118:], uint16(t.Flags))
	if t.Flags.Has(TransferImported) {
		le.PutUint64(b[120:], uint64(t.Timestamp))
	}
}

func readTransfer(b []byte) Transfer {
	return Transfer{
		ID:              getU128(b),
		DebitAccountID:  getU128(b[16:]),
		CreditAccountID: getU128(b[32:]),
		Amount:          getU128(b[48:]),
		PendingID:       getU128(b[64:]),
		UserData128:     getU128(b[80:]),
		UserData64:      le.Uint64(b[96:]),
		UserData32:      le.Uint32(b[104:]),
		Timeout:         le.Uint32(b[108:]),
		Ledger:          le.Uint32(b[112:]),
		Code:            le.Uint16(b[116:]),
		Flags:           TransferFlags(le.Uint16(b[118:])),
		Timestamp:       Timestamp(le.Uint64(b[120:])),
	}
}

func readAccountResult(b []byte) AccountResult {
	return AccountResult{Timestamp: Timestamp(le.Uint64(b)), Status: AccountStatus(le.Uint32(b[8:]))}
}

func readTransferResult(b []byte) TransferResult {
	return TransferResult{Timestamp: Timestamp(le.Uint64(b)), Status: TransferStatus(le.Uint32(b[8:]))}
}

func readPending(b []byte) PendingStatus { return PendingStatus(le.Uint32(b)) }

func (f *Filter) write(r Range) []byte {
	b := make([]byte, 64)
	putU128(b, f.UserData128)
	le.PutUint64(b[16:], f.UserData64)
	le.PutUint32(b[24:], f.UserData32)
	le.PutUint32(b[28:], f.Ledger)
	le.PutUint16(b[32:], f.Code)
	le.PutUint16(b[34:], uint16(oneIf(r.Reversed)))
	le.PutUint64(b[40:], uint64(r.From))
	le.PutUint64(b[48:], uint64(r.To))
	le.PutUint64(b[56:], uint64(r.Limit))
	return b
}

func oneIf(yes bool) uint64 {
	if yes {
		return 1
	}
	return 0
}

func readAccountBalance(b []byte) AccountBalance {
	return AccountBalance{Timestamp: Timestamp(le.Uint64(b)), Balances: readBalances(b[8:])}
}

func readChange(b []byte) Change {
	known := le.Uint32(b[12:])
	party := func(b []byte, bit uint32) ChangedAccount {
		a := readAccount(b)
		changed := ChangedAccount{ID: a.ID, UserData128: a.UserData128, UserData64: a.UserData64, UserData32: a.UserData32, Code: a.Code, Timestamp: a.Timestamp}
		if known&bit != 0 {
			changed.Balances = &a.Balances
		}
		return changed
	}
	return Change{
		Kind:          ChangeKind(le.Uint32(b[8:])),
		Timestamp:     Timestamp(le.Uint64(b)),
		Transfer:      readTransfer(b[16:]),
		DebitAccount:  party(b[16+recordSize:], 1),
		CreditAccount: party(b[16+2*recordSize:], 2),
	}
}

func readStats(b []byte) Stats {
	// A server from before there were clusters says less: it is a ledger on its own.
	n := [16]uint64{9: 1, 11: uint64(RoleLeader)}
	for i := 0; i < len(n) && 8*i+8 <= len(b); i++ {
		n[i] = le.Uint64(b[8*i:])
	}
	return Stats{
		Accounts: n[0], Transfers: n[1], Clients: n[2], Uptime: time.Duration(n[3]), Busy: time.Duration(n[4]),
		Requests: n[5], Refused: n[6], Batches: n[7], Events: n[8],
		Servers: n[9], Server: n[10], Role: Role(n[11]), Leader: n[12], Term: n[13], Log: n[14], Lag: n[15],
	}
}

// readServers reads the list of a cluster's servers, which follows three numbers.
func readServers(b []byte) []Server {
	if len(b) < 24 {
		return nil
	}
	return readAll(b[24:], recordSize, func(b []byte) Server {
		length := min(le.Uint64(b[24:]), recordSize-32)
		return Server{Number: le.Uint64(b), Voter: le.Uint64(b[8:]) == 1, Address: string(b[32 : 32+length])}
	})
}
