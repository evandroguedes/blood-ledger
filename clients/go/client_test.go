package tigerblood

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

var ctx = context.Background()

var accounts = []Account{
	{ID: U128(1), Ledger: 840, Code: 1},
	{ID: U128(2), Ledger: 840, Code: 2, Flags: AccountDebitsMustNotExceedCredits | AccountHistory, UserData64: 77},
}

func deposit(amount uint64) Transfer {
	return Transfer{ID: NewID(), DebitAccountID: U128(1), CreditAccountID: U128(2), Amount: U128(amount), Ledger: 840, Code: 1}
}

func equal(t *testing.T, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
}

func statuses[R AccountResult | TransferResult](results []R) string {
	var all []string
	for _, r := range results {
		all = append(all, fmt.Sprint(reflect.ValueOf(r).Field(0)))
	}
	return strings.Join(all, " ")
}

// pay makes transfers that must all be created, and answers them with their timestamps.
func pay(t *testing.T, c *Client, transfers ...Transfer) []Transfer {
	t.Helper()
	for i, r := range must(c.CreateTransfers(ctx, transfers)) {
		equal(t, r.Status, TransferCreated)
		transfers[i].Timestamp = r.Timestamp
	}
	return transfers
}

func TestMoneyMovesIsHeldPostedAndListed(t *testing.T) {
	c, _, _ := oneServer(t)
	equal(t, statuses(must(c.CreateAccounts(ctx, accounts))), "Created Created")
	equal(t, statuses(must(c.CreateAccounts(ctx, accounts))), "Exists Exists")
	paid := pay(t, c, deposit(5000))[0]
	equal(t, must(c.CreateTransfers(ctx, []Transfer{paid})), []TransferResult{{TransferExists, paid.Timestamp}})

	hold := Transfer{ID: NewID(), DebitAccountID: U128(2), CreditAccountID: U128(1), Amount: U128(1500), Ledger: 840, Code: 2, Timeout: 60, Flags: TransferPending}
	tooMuch := hold
	tooMuch.ID, tooMuch.Amount = NewID(), U128(4000)
	equal(t, statuses(must(c.CreateTransfers(ctx, []Transfer{hold, tooMuch}))), "Created ExceedsCredits")
	equal(t, must(c.PendingStatuses(ctx, []Uint128{hold.ID, paid.ID, U128(9)})), []PendingStatus{PendingPending, PendingNone, PendingNotFound})
	post := pay(t, c, Transfer{ID: NewID(), PendingID: hold.ID, Amount: PostAll, Flags: TransferPostPending})[0]
	equal(t, must(c.PendingStatuses(ctx, []Uint128{hold.ID})), []PendingStatus{PendingPosted})

	found := must(c.LookupAccounts(ctx, []Uint128{U128(1), U128(99), U128(2)}))
	equal(t, len(found), 2)
	bank, alice := found[0], found[1]
	equal(t, bank.DebitsPosted.Minus(bank.CreditsPosted).String(), "3500")
	equal(t, alice.DebitsPosted.Minus(alice.CreditsPosted).String(), "-3500")
	equal(t, []any{alice.DebitsPending, alice.UserData64, alice.Flags}, []any{U128(0), uint64(77), accounts[1].Flags})
	equal(t, must(c.ListAccounts(ctx, 1, 1)), []Account{alice})

	page := must(c.AccountTransfers(ctx, U128(2), 0, 2))
	equal(t, []Uint128{page[0].ID, page[1].ID}, []Uint128{post.ID, hold.ID})
	equal(t, must(c.AccountTransfers(ctx, U128(2), page[1].Timestamp, 0)), []Transfer{paid})
	// All fields come back as they were sent.
	hold.Timestamp = page[1].Timestamp
	equal(t, must(c.LookupTransfers(ctx, []Uint128{hold.ID})), []Transfer{hold})
	stats := must(c.Stats(ctx))
	equal(t, []any{stats.Transfers, stats.Accounts, stats.Role, stats.Leader, stats.Servers}, []any{uint64(3), uint64(2), RoleLeader, uint64(0), uint64(1)})
}

func TestLargeNumbersSurvive(t *testing.T) {
	c, _, _ := oneServer(t)
	n := func(i uint64) Uint128 { return Uint128{Lo: 5 + i, Hi: 1<<63 + 1} }
	two := []Account{
		{ID: n(0), Ledger: 1<<32 - 1, Code: 1<<16 - 1, UserData128: n(7), UserData64: 1<<64 - 1, UserData32: 1<<32 - 1},
		{ID: n(1), Ledger: 1<<32 - 1, Code: 1<<16 - 1},
	}
	equal(t, statuses(must(c.CreateAccounts(ctx, two))), "Created Created")
	transfer := pay(t, c, Transfer{
		ID: n(0), DebitAccountID: n(0), CreditAccountID: n(1), Amount: n(3), Ledger: 1<<32 - 1, Code: 1<<16 - 1,
		UserData128: n(2), UserData64: 1<<64 - 2, UserData32: 1<<32 - 2,
	})[0]
	equal(t, must(c.QueryTransfers(ctx, Filter{UserData128: n(2)})), []Transfer{transfer})
	found := must(c.LookupAccounts(ctx, []Uint128{n(0), n(1)}))
	two[0].DebitsPosted, two[1].CreditsPosted = n(3), n(3)
	two[0].Timestamp, two[1].Timestamp = found[0].Timestamp, found[1].Timestamp
	equal(t, found, two)
}

func TestPastBalancesQueriesAndChanges(t *testing.T) {
	c, _, _ := oneServer(t)
	must(c.CreateAccounts(ctx, accounts))
	var made []Transfer
	for i, amount := range []uint64{500, 70, 3} {
		transfer := deposit(amount)
		transfer.UserData128, transfer.UserData32 = U128(9), uint32(i)
		made = append(made, pay(t, c, transfer)...)
	}
	balances := must(c.AccountBalances(ctx, U128(2), Range{}))
	equal(t, len(balances), 3)
	for i, credits := range []uint64{500, 570, 573} {
		equal(t, balances[i], AccountBalance{made[i].Timestamp, Balances{CreditsPosted: U128(credits)}})
	}
	then := must(c.AccountBalances(ctx, U128(2), Range{To: made[2].Timestamp - 1, Limit: 1, Reversed: true}))
	equal(t, then, balances[1:2])
	equal(t, must(c.AccountBalances(ctx, U128(1), Range{})), []AccountBalance{})

	equal(t, must(c.QueryTransfers(ctx, Filter{UserData128: U128(9)})), made)
	equal(t, must(c.QueryTransfers(ctx, Filter{UserData128: U128(9), UserData32: 2, Code: 1})), made[2:])
	equal(t, must(c.QueryTransfers(ctx, Filter{Ledger: 840, Range: Range{Limit: 2, Reversed: true}})), []Transfer{made[2], made[1]})
	hourAgo := At(time.Now().Add(-time.Hour))
	equal(t, must(c.QueryTransfers(ctx, Filter{Range: Range{To: hourAgo}})), []Transfer{})
	equal(t, len(must(c.QueryTransfers(ctx, Filter{Range: Range{From: hourAgo}}))), 3)
	equal(t, must(c.QueryAccounts(ctx, Filter{UserData64: 77}))[0].ID, U128(2))

	changes := must(c.Changes(ctx, 0, 0))
	equal(t, len(changes), 3)
	for i, change := range changes {
		equal(t, []any{change.Kind, change.Timestamp, change.Transfer}, []any{ChangeSinglePhase, made[i].Timestamp, made[i]})
	}
	equal(t, *changes[1].CreditAccount.Balances, balances[1].Balances)
	equal(t, changes[1].CreditAccount.UserData64, uint64(77))
	equal(t, changes[1].DebitAccount.Balances, (*Balances)(nil))
	equal(t, must(c.Changes(ctx, made[0].Timestamp, 1)), changes[1:2])
	equal(t, must(c.Changes(ctx, made[2].Timestamp, 0)), []Change{})
}

func TestAQueryForMoreThanOneAnswerHoldsGetsItAll(t *testing.T) {
	c, _, _ := oneServer(t)
	must(c.CreateAccounts(ctx, accounts))
	for range 3 {
		batch := make([]Transfer, MaxBatch)
		for i := range batch {
			batch[i] = deposit(1)
			batch[i].UserData32 = 5
		}
		pay(t, c, batch...)
	}
	for _, reversed := range []bool{false, true} {
		found := must(c.QueryTransfers(ctx, Filter{UserData32: 5, Range: Range{Limit: 1e6, Reversed: reversed}}))
		unique := map[Uint128]bool{}
		for _, transfer := range found {
			unique[transfer.ID] = true
		}
		equal(t, []int{len(found), len(unique)}, []int{24570, 24570})
		equal(t, len(must(c.QueryTransfers(ctx, Filter{UserData32: 5, Range: Range{Limit: 9000, Reversed: reversed}}))), 9000)
		equal(t, len(must(c.AccountBalances(ctx, U128(2), Range{Limit: 1e6, Reversed: reversed}))), 24570)
	}
	count := 0
	var last Timestamp
	for change, err := range c.FollowChanges(ctx, 0, time.Millisecond) {
		if err != nil || change.Timestamp <= last {
			t.Fatal(err, change.Timestamp, last)
		}
		last = change.Timestamp
		count++
		if count == 24570 {
			pay(t, c, deposit(7))
		}
		if count == 24571 {
			equal(t, change.Transfer.Amount, U128(7))
			break
		}
	}
	equal(t, count, 24571)
}

func TestFollowingEnds(t *testing.T) {
	c, _, _ := oneServer(t)
	must(c.CreateAccounts(ctx, accounts))
	pay(t, c, deposit(1))
	short, cancel := context.WithCancel(ctx)
	started := time.Now()
	for _, end := range []func(){cancel, c.Close} {
		for _, err := range c.FollowChanges(short, 0, time.Minute) {
			if err != nil {
				t.Fatal(err)
			}
			time.AfterFunc(50*time.Millisecond, end)
		}
		short = ctx
	}
	if time.Since(started) > 5*time.Second {
		t.Fatal("it waited")
	}
}

func TestImporting(t *testing.T) {
	c, _, _ := oneServer(t)
	day := func(n int) Timestamp { return At(time.Date(2020, 1, n, 0, 0, 0, 0, time.UTC)) }
	old := []Account{accounts[0], accounts[1]}
	for i := range old {
		old[i].Flags |= AccountImported
		old[i].Timestamp = day(i + 1)
	}
	equal(t, statuses(must(c.CreateAccounts(ctx, old))), "Created Created")
	first, second := deposit(3), deposit(4)
	first.Flags, first.Timestamp = TransferImported, day(3)
	second.Flags, second.Timestamp = TransferImported, day(3)
	equal(t, statuses(must(c.CreateTransfers(ctx, []Transfer{first, second, deposit(1)}))), "Created ImportedEventTimestampMustNotRegress ImportedEventExpected")
	found := must(c.QueryTransfers(ctx, Filter{Range: Range{To: day(3)}}))
	equal(t, found, []Transfer{first})
	equal(t, found[0].Timestamp.Time(), time.Date(2020, 1, 3, 0, 0, 0, 0, time.UTC))
}

func TestCallsThatOverlapShareBatches(t *testing.T) {
	c, _, _ := oneServer(t)
	must(c.CreateAccounts(ctx, accounts))
	before := must(c.Stats(ctx))
	var all sync.WaitGroup
	var created atomic.Int64
	for range 5000 {
		all.Add(1)
		go func() {
			defer all.Done()
			if results, err := c.CreateTransfers(ctx, []Transfer{deposit(1)}); err == nil && results[0].Status == TransferCreated {
				created.Add(1)
			}
		}()
	}
	all.Wait()
	equal(t, created.Load(), int64(5000))
	after := must(c.Stats(ctx))
	equal(t, after.Transfers, uint64(5000))
	if batches := after.Batches - before.Batches; batches > 2000 {
		t.Fatalf("%d batches", batches)
	}
}

// payWhile pays from many goroutines while `disturb` runs. Every payment must arrive exactly once.
func payWhile(t *testing.T, c *Client, disturb func()) uint64 {
	t.Helper()
	before := must(c.Stats(ctx)).Transfers
	var stop atomic.Bool
	var total atomic.Uint64
	var payers sync.WaitGroup
	for range 8 {
		payers.Add(1)
		go func() {
			defer payers.Done()
			for !stop.Load() {
				batch := make([]Transfer, 1+rand.IntN(200))
				for i := range batch {
					batch[i] = deposit(1)
				}
				results, err := c.CreateTransfers(ctx, batch)
				if err != nil {
					t.Error(err)
					return
				}
				for _, r := range results {
					if r.Status != TransferCreated && r.Status != TransferExists {
						t.Error(r.Status)
					}
				}
				total.Add(uint64(len(batch)))
			}
		}()
	}
	disturb()
	stop.Store(true)
	payers.Wait()
	paid := before + total.Load()
	if total.Load() < 1000 {
		t.Errorf("only %d payments", total.Load())
	}
	equal(t, must(c.LookupAccounts(ctx, []Uint128{U128(2)}))[0].CreditsPosted, U128(paid))
	equal(t, must(c.Stats(ctx)).Transfers, paid)
	return paid
}

func TestPaymentsGoThroughExactlyOnceWhileTheServerIsKilled(t *testing.T) {
	c, server, directory := oneServer(t)
	must(c.CreateAccounts(ctx, accounts))
	address := server.address
	paid := payWhile(t, c, func() {
		for range 6 {
			time.Sleep(time.Duration(100+rand.IntN(300)) * time.Millisecond)
			server.stop(syscall.SIGKILL)
			server = serve(t, directory, address)
		}
	})
	equal(t, server.stop(syscall.SIGTERM), 0)
	if said := command(t, "audit", directory); !strings.Contains(said, fmt.Sprintf("ok: 2 accounts, %d transfers", paid)) {
		t.Fatal(said)
	}
}

func TestStatusesAreThoseOfTheOtherClients(t *testing.T) {
	source := string(must(os.ReadFile(mainFolder + "/clients/node/index.js")))
	table := func(name string) map[uint64]string {
		_, rest, _ := strings.Cut(source, "const "+name+" = {")
		body, _, _ := strings.Cut(rest, "\n}")
		found := map[uint64]string{}
		for _, match := range regexp.MustCompile(`(\w+): '(\w+)'`).FindAllStringSubmatch(body, -1) {
			found[must(strconv.ParseUint(match[1], 0, 32))] = match[2]
		}
		return found
	}
	ours := map[uint64]string{}
	for status, name := range accountStatusNames {
		ours[uint64(status)] = name
	}
	equal(t, ours, table("ACCOUNT_STATUS"))
	clear(ours)
	for status, name := range transferStatusNames {
		ours[uint64(status)] = name
	}
	equal(t, ours, table("TRANSFER_STATUS"))
	equal(t, TransferStatus(12345).String(), "Unknown(12345)")
}

func TestUint128(t *testing.T) {
	for _, text := range []string{"0", "18446744073709551615", "18446744073709551616", "340282366920938463463374607431768211455"} {
		n := must(ParseUint128(text))
		equal(t, n.String(), text)
		equal(t, must(Uint128FromBig(n.Big())), n)
		var again Uint128
		if err := json.Unmarshal(must(json.Marshal(n)), &again); err != nil || again != n {
			t.Fatal(err, again)
		}
	}
	for _, text := range []string{"-1", "340282366920938463463374607431768211456", "1.5", ""} {
		if _, err := ParseUint128(text); err == nil {
			t.Fatal(text)
		}
	}
	numbers := []Uint128{{0, 0}, {5, 0}, {^uint64(0), 0}, {0, 1}, {5, 1}, {0, 2}}
	for i, a := range numbers {
		for j, b := range numbers {
			equal(t, a.Cmp(b), big.NewInt(int64(i)).Cmp(big.NewInt(int64(j))))
		}
	}
	last := NewID()
	for range 1000 {
		next := NewID()
		equal(t, next.Cmp(last), 1)
		last = next
	}
	if age := time.Since(time.UnixMilli(int64(last.Hi >> 16))); age < 0 || age > time.Minute {
		t.Fatal(age)
	}
}

func TestWrongValuesAreRefused(t *testing.T) {
	c := connect(t, "127.0.0.1:1")
	if _, err := c.LookupAccounts(ctx, make([]Uint128, MaxBatch+1)); !errors.Is(err, ErrTooLarge) {
		t.Fatal(err)
	}
	for _, address := range []string{"", "nowhere", "host:", ":1", "host:70000", "127.0.0.1:1,"} {
		if _, err := Connect(address); err == nil {
			t.Fatal(address)
		}
	}
}

// The example of the README is a whole program, which must do what it says.
func TestTheExampleWorks(t *testing.T) {
	_, server, _ := oneServer(t)
	_, rest, _ := strings.Cut(string(must(os.ReadFile("README.md"))), "```go\n")
	example, _, _ := strings.Cut(rest, "```")
	directory := t.TempDir()
	write := func(name, text string) {
		if err := os.WriteFile(filepath.Join(directory, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	module := "github.com/evandroguedes/blood-ledger/clients/go"
	write("main.go", strings.ReplaceAll(example, "127.0.0.1:7171", server.address))
	write("go.mod", fmt.Sprintf("module example\n\ngo 1.23\n\nrequire %s v0.0.0\n\nreplace %s => %s\n", module, module, must(filepath.Abs("."))))
	run := exec.Command("go", "run", ".")
	run.Dir = directory
	out, err := run.CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	equal(t, string(out), "Created\nExceedsCredits\n5000\n")
}
