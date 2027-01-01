package tigerblood

// The client and a real cluster, whose servers are killed, frozen and exchanged.

import (
	"errors"
	"math/rand/v2"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestWhicheverServerIsAskedFirst(t *testing.T) {
	t.Parallel()
	cluster := aCluster(t, 3)
	for first := range 3 {
		addresses := append(append([]string{}, cluster.addresses[first:]...), cluster.addresses[:first]...)
		c := connect(t, strings.Join(addresses, ","))
		must(c.CreateAccounts(ctx, accounts))
		pay(t, c, deposit(10))
		equal(t, must(c.LookupAccounts(ctx, []Uint128{U128(2)}))[0].CreditsPosted, U128(uint64(10*(first+1))))
		for i, server := range must(c.Servers(ctx)) {
			equal(t, server.Address, cluster.addresses[i])
		}
	}
}

func TestNoPaymentIsLostWhileLeadersAreKilledAndFrozen(t *testing.T) {
	t.Parallel()
	cluster := aCluster(t, 3)
	c := connect(t, strings.Join(cluster.addresses, ","))
	c.link.patience = 500 * time.Millisecond
	must(c.CreateAccounts(ctx, accounts))
	payWhile(t, c, func() {
		for round := range 5 {
			time.Sleep(time.Duration(200+rand.IntN(400)) * time.Millisecond)
			i := cluster.leader()
			if round%2 == 1 {
				// It keeps its connections and says nothing.
				process := cluster.running[i].command.Process
				process.Signal(syscall.SIGSTOP)
				time.Sleep(1500 * time.Millisecond)
				process.Signal(syscall.SIGCONT)
			} else {
				cluster.stop(i)
				time.Sleep(time.Duration(rand.IntN(600)) * time.Millisecond)
				cluster.start(i)
			}
		}
	})
}

func TestEveryServerIsExchanged(t *testing.T) {
	t.Parallel()
	cluster := aCluster(t, 3)
	c := connect(t, strings.Join(cluster.addresses, ","))
	c.link.learn = 100 * time.Millisecond
	must(c.CreateAccounts(ctx, accounts))
	payWhile(t, c, func() {
		for old := range 3 {
			added := cluster.add()
			voter := false
			for tries := 0; tries < 400 && !voter; tries++ {
				time.Sleep(50 * time.Millisecond)
				for _, server := range must(c.Servers(ctx)) {
					voter = voter || server.Number == uint64(added) && server.Voter
				}
			}
			left := must(c.RemoveServer(ctx, uint64(old)))
			equal(t, []uint64{left[0].Number, left[1].Number, left[2].Number}, []uint64{uint64(old + 1), uint64(old + 2), uint64(old + 3)})
			time.Sleep(300 * time.Millisecond)
			cluster.stop(old)
		}
	})
	if _, _, err := c.AddServer(ctx, cluster.addresses[3]); !errors.Is(err, ErrNotPossible) {
		t.Fatal(err)
	}
	// Nobody is left of those that it was told of at first.
	cluster.stop(cluster.leader())
	pay(t, c, deposit(1))
	number, servers, err := c.AddServer(ctx, "127.0.0.1:9")
	if err != nil {
		t.Fatal(err)
	}
	equal(t, number, uint64(6))
	equal(t, servers[len(servers)-1], Server{Number: 6, Address: "127.0.0.1:9"})
}
