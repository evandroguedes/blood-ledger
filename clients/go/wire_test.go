package tigerblood

// The client and servers that behave badly, which the test plays itself.

import (
	"context"
	"errors"
	"hash/crc32"
	"io"
	"net"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func frame(number uint64, operation, status uint16, body []byte) []byte {
	b := make([]byte, headerSize)
	le.PutUint32(b, magic)
	le.PutUint16(b[4:], operation)
	le.PutUint16(b[6:], status)
	le.PutUint64(b[8:], number)
	le.PutUint32(b[16:], uint32(len(body)))
	le.PutUint32(b[20:], crc32.Update(crc32.ChecksumIEEE(b[:20]), crc32.IEEETable, body))
	return append(b, body...)
}

// totals is an answer to Stats with this many accounts.
func totals(accounts uint64) []byte { return append(numbers(accounts), make([]byte, 120)...) }

func good7(number uint64) []byte { return frame(number, opStats, 0, totals(7)) }

func list96(addresses ...string) []byte {
	b := make([]byte, 24)
	for i, address := range addresses {
		b = append(b, numbers(uint64(i), 1, 9, uint64(len(address)))...)
		b = append(b, address...)
		b = append(b, make([]byte, 96-len(address))...)
	}
	return b
}

// peer is the server's end of a connection.
type peer struct {
	net.Conn
	t *testing.T
}

// request reads the next one. It answers false when the client hangs up.
func (p peer) request() (number uint64, operation uint16, ok bool) {
	head := make([]byte, headerSize)
	if _, err := io.ReadFull(p, head); err != nil {
		return 0, 0, false
	}
	body := make([]byte, le.Uint32(head[16:]))
	if _, err := io.ReadFull(p, body); err != nil {
		return 0, 0, false
	}
	if le.Uint32(head[20:]) != crc32.Update(crc32.ChecksumIEEE(head[:20]), crc32.IEEETable, body) {
		p.t.Error("a damaged request")
	}
	return le.Uint64(head[8:]), le.Uint16(head[4:]), true
}

type fake struct {
	net.Listener
	address     string
	connections atomic.Int64
}

// play runs one of the scripts for each connection, in turn, and the last one for all others.
func play(t *testing.T, scripts ...func(peer)) *fake {
	f := &fake{Listener: must(net.Listen("tcp", "127.0.0.1:0"))}
	f.address = f.Addr().String()
	var all sync.WaitGroup
	t.Cleanup(all.Wait)
	t.Cleanup(func() { f.Close() })
	all.Add(1)
	go func() {
		defer all.Done()
		for {
			connection, err := f.Accept()
			if err != nil {
				return
			}
			script := scripts[min(int(f.connections.Add(1))-1, len(scripts)-1)]
			all.Add(1)
			go func() {
				defer all.Done()
				defer connection.Close()
				script(peer{connection, t})
			}()
		}
	}()
	return f
}

// answers answers every request with this status and body.
func answers(status uint16, body []byte) func(peer) {
	return func(p peer) {
		for {
			number, operation, ok := p.request()
			if !ok {
				return
			}
			p.Write(frame(number, operation, status, body))
		}
	}
}

var good = answers(0, totals(7))

func silent(p peer) { io.Copy(io.Discard, p) }

func seven(t *testing.T, c *Client) {
	t.Helper()
	stats, err := c.Stats(ctx)
	if err != nil {
		t.Fatal(err)
	}
	equal(t, stats.Accounts, uint64(7))
}

func fails(t *testing.T, c *Client, want error) {
	t.Helper()
	if _, err := c.Stats(ctx); !errors.Is(err, want) {
		t.Fatalf("got %v, want %v", err, want)
	}
}

func TestAnswersArriveInAnyPiecesAndOrder(t *testing.T) {
	c := connect(t, play(t, func(p peer) {
		var all []byte
		for range 20 {
			number, _, _ := p.request()
			all = append(frame(number, opStats, 0, totals(number)), all...)
		}
		for len(all) > 0 {
			n, _ := p.Write(all[:min(37, len(all))])
			all = all[n:]
			time.Sleep(50 * time.Microsecond)
		}
		silent(p)
	}).address)
	got := make(chan int, 20)
	for range 20 {
		go func() {
			stats, _ := c.Stats(ctx)
			got <- int(stats.Accounts)
		}()
	}
	var all, want []int
	for i := range 20 {
		all = append(all, <-got)
		want = append(want, i+1)
	}
	sort.Ints(all)
	equal(t, all, want)
}

func TestWhatWasNotAnsweredIsAskedAgain(t *testing.T) {
	damaged := good7(1)
	damaged[40] ^= 1
	huge := append(good7(1)[:16], 255, 255, 255, 255, 255, 255, 255, 255)
	var scripts []func(peer)
	for i, bytes := range [][]byte{nil, good7(1)[:50], damaged, huge, []byte("HTTP/1.1 400 Bad Request\r\n\r\n")} {
		scripts = append(scripts, func(p peer) {
			if number, _, _ := p.request(); number != 1 {
				t.Errorf("request %d", number)
			}
			p.Write(bytes)
			if stays := i == 2 || i == 3; stays {
				silent(p) // so it is the client that must hang up
			}
		})
	}
	f := play(t, append(scripts, good)...)
	seven(t, connect(t, f.address))
	equal(t, f.connections.Load(), int64(6))
}

func TestFailuresHaveAName(t *testing.T) {
	c := connect(t, play(t, func(p peer) {
		number, _, _ := p.request()
		p.Write(frame(number, opStats, 5, nil))
		number, _, _ = p.request()
		p.Write(frame(number, opStats, 99, nil))
		p.request()
		p.Write(frame(0, 0, 3, nil))
	}, good).address)
	fails(t, c, ErrDiskFailed)
	if _, err := c.Stats(ctx); err == nil || !strings.Contains(err.Error(), "unknown status 99") {
		t.Fatal(err)
	}
	fails(t, c, ErrTooManyClients)
	seven(t, c)
}

func TestNoAnswer(t *testing.T) {
	f := play(t, silent, good)
	c := connect(t, f.address, Options{Timeout: 100 * time.Millisecond})
	fails(t, c, ErrNoAnswer)
	// The server may be gone without a word, so the next call does not trust this connection.
	seven(t, c)
	equal(t, f.connections.Load(), int64(2))
}

func TestTheContextEndsACall(t *testing.T) {
	c := connect(t, play(t, silent).address)
	short, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	defer cancel()
	if _, err := c.Stats(short); !errors.Is(err, ErrNoAnswer) || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if _, err := c.Stats(short); errors.Is(err, ErrNoAnswer) || !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err) // nothing was sent this time
	}
}

func TestClosingEndsTheCallsThatWait(t *testing.T) {
	c := connect(t, play(t, silent).address)
	time.AfterFunc(50*time.Millisecond, c.Close)
	fails(t, c, ErrClosed)
	fails(t, c, ErrClosed)
	c.Close()
}

func TestTheLeaderIsFollowed(t *testing.T) {
	leader := play(t, good) // which the client was not told of
	lost := play(t, answers(statusNotLeader, nil))
	follower := play(t, answers(statusNotLeader, []byte(leader.address)))
	c := connect(t, lost.address+","+follower.address)
	seven(t, c)
	seven(t, c)
	equal(t, []int64{lost.connections.Load(), follower.connections.Load(), leader.connections.Load()}, []int64{1, 1, 1})
}

func TestASilentServerDoesNotKeepAClusterWaiting(t *testing.T) {
	second := play(t, func(p peer) {
		number, _, _ := p.request()
		p.Write(good7(number))
		// After its first answer, the client asks which servers there are.
		number, operation, _ := p.request()
		p.Write(frame(number, operation, 0, list96()))
		number, _, _ = p.request()
		p.Write(good7(number))
		silent(p)
	})
	third := play(t, good)
	c := connect(t, play(t, silent).address+","+second.address+","+third.address)
	c.link.patience = 100 * time.Millisecond
	seven(t, c)
	// One that is asked nothing for long is not a silent one.
	time.Sleep(200 * time.Millisecond)
	seven(t, c)
	equal(t, []int64{second.connections.Load(), third.connections.Load()}, []int64{1, 0})
	time.Sleep(200 * time.Millisecond)
	seven(t, c)
	equal(t, []int64{second.connections.Load(), third.connections.Load()}, []int64{1, 1})
}

func TestAllThatWaitsGoesOutInOrder(t *testing.T) {
	orders := make(chan []uint64, 2)
	script := func(answers bool) func(peer) {
		return func(p peer) {
			time.Sleep(200 * time.Millisecond) // until the network can't take more
			var order []uint64
			for range 81 {
				number, _, _ := p.request()
				order = append(order, number)
			}
			orders <- order
			if answers {
				for _, number := range order {
					p.Write(frame(number, opLookupAccounts, 0, nil))
				}
				silent(p)
			}
		}
	}
	c := connect(t, play(t, script(false), script(true)).address)
	var asking sync.WaitGroup
	ask := func() {
		defer asking.Done()
		if _, err := c.LookupAccounts(ctx, make([]Uint128, MaxBatch)); err != nil {
			t.Error(err)
		}
	}
	asking.Add(81)
	for range 80 {
		go ask()
	}
	time.Sleep(100 * time.Millisecond)
	go ask()
	asking.Wait()
	want := make([]uint64, 81)
	for i := range want {
		want[i] = uint64(i + 1)
	}
	equal(t, <-orders, want)
	equal(t, <-orders, want)
}

func TestAnIdleClientDoesNotConnectAgain(t *testing.T) {
	f := play(t, func(p peer) {
		number, _, _ := p.request()
		p.Write(good7(number))
		p.request() // which servers there are, and that gets no answer
	})
	other := play(t, good)
	c := connect(t, f.address+","+other.address)
	seven(t, c)
	time.Sleep(200 * time.Millisecond)
	equal(t, []int64{f.connections.Load(), other.connections.Load()}, []int64{1, 0})
}

func TestNewServersAreLearned(t *testing.T) {
	added := play(t, good)
	var old *fake
	ready := make(chan struct{})
	old = play(t, func(p peer) {
		<-ready
		for {
			number, operation, ok := p.request()
			if !ok {
				return
			}
			if operation == opServers {
				p.Write(frame(number, operation, 0, list96(added.address)))
				old.Close()
				return
			}
			p.Write(good7(number))
		}
	})
	close(ready)
	gone := play(t, good)
	gone.Close()
	c := connect(t, old.address+","+gone.address)
	for range 3 {
		seven(t, c)
		time.Sleep(20 * time.Millisecond)
	}
	equal(t, added.connections.Load(), int64(1))
}
