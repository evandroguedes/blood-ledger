package tigerblood

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	headerSize = 24
	magic      = 0x31474c42 // "BLG1"
	// More than any answer has. A longer one is damaged.
	maxBody = 1 << 21
)

const (
	opCreateAccounts = iota + 1
	opCreateTransfers
	opLookupAccounts
	opLookupTransfers
	opAccountTransfers
	opPendingStatuses
	opListAccounts
	opStats
	opServers
	opAddServer
	opRemoveServer
	opQueryAccounts
	opQueryTransfers
	opAccountBalances
	opChanges
)

const (
	statusOk        = 0
	statusNotLeader = 7
)

// Error is why a request failed. Compare with [errors.Is]:
//
//	if errors.Is(err, tigerblood.ErrNoAnswer) { ... }
type Error struct{ text string }

func (e *Error) Error() string { return "tigerblood: " + e.text }

var (
	// ErrNoAnswer means that no answer came in time. What was asked for may or may not have happened:
	// send the same again, with the same ids, to find out.
	ErrNoAnswer = &Error{"no answer"}
	// ErrClosed means that the client was closed.
	ErrClosed = &Error{"the client was closed"}
	// ErrBadAnswer means that the answer makes no sense.
	ErrBadAnswer = &Error{"bad answer"}
	// ErrTooLarge means that there were more than [MaxBatch] events or ids in one call.
	ErrTooLarge = &Error{"at most 8190 events or ids in one call"}

	// What the server can say. docs/protocol.md explains them.
	ErrBadFrame       = &Error{"bad frame"}
	ErrBadRequest     = &Error{"bad request"}
	ErrTooManyClients = &Error{"too many clients"}
	ErrFull           = &Error{"the ledger is full"}
	ErrDiskFailed     = &Error{"the disk of the server failed"}
	ErrDamaged        = &Error{"data needed for the answer is damaged"}
	ErrNotPossible    = &Error{"the servers can't be changed in this way"}
)

func errorOf(status uint16) error {
	known := []*Error{nil, ErrBadFrame, ErrBadRequest, ErrTooManyClients, ErrFull, ErrDiskFailed, ErrDamaged, nil, ErrNotPossible}
	if int(status) < len(known) && known[status] != nil {
		return known[status]
	}
	return &Error{"unknown status " + strconv.Itoa(int(status))}
}

type address struct{ hostPort, text string }

func parseAddress(text string) (address, error) {
	one := strings.TrimSpace(text)
	host, port, err := net.SplitHostPort(one)
	if err == nil && host == "" {
		err = errors.New("no host")
	}
	if err == nil {
		_, err = strconv.ParseUint(port, 10, 16)
	}
	if err != nil {
		return address{}, fmt.Errorf("tigerblood: not an address: %q: %w", one, err)
	}
	return address{net.JoinHostPort(host, port), one}, nil
}

type answer struct {
	body []byte
	err  error
}

type request struct {
	number uint64
	frame  []byte
	asked  time.Time
	// done has room for the one answer, so that nobody waits for a caller who gave up.
	done chan answer
}

// link is the connection to the server, or to whichever server of a cluster leads. One goroutine
// connects and reads, and for each connection another one writes. They run while there is a
// connection or something to ask.
type link struct {
	timeout  time.Duration
	patience time.Duration // how long a client of a cluster waits for one server before it tries another
	learn    time.Duration // how often it asks the cluster, while it works with it, which servers there are
	given    []address     // the servers that it was told of at first

	ctx   context.Context // ends when the client is closed
	close context.CancelFunc

	mu         sync.Mutex
	servers    []address
	current    int
	lastNumber uint64
	waiting    map[uint64]*request // without an answer
	running    bool
	connection net.Conn // once it is open
	// outbox holds frames for the connection, and a word in mail says that there are some.
	outbox [][]byte
	mail   chan struct{}
	heard  time.Time // when the server last said something
	// pause is how long to wait after a failed attempt.
	pause    time.Duration
	learned  time.Time
	learning uint64 // the number of the request that asks for the servers
}

func newLink(addresses []string, timeout time.Duration) (*link, error) {
	l := &link{timeout: timeout, patience: 5 * time.Second, learn: 10 * time.Second, waiting: map[uint64]*request{}, pause: firstPause}
	for _, text := range addresses {
		one, err := parseAddress(text)
		if err != nil {
			return nil, err
		}
		l.given = append(l.given, one)
	}
	l.servers = slices.Clone(l.given)
	l.ctx, l.close = context.WithCancel(context.Background())
	return l, nil
}

const firstPause = 10 * time.Millisecond

// ask sends a request and waits for its answer.
func (l *link) ask(ctx context.Context, operation uint16, body []byte) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err // nothing was sent
	}
	l.mu.Lock()
	if l.ctx.Err() != nil {
		l.mu.Unlock()
		return nil, ErrClosed
	}
	r := l.send(operation, body)
	if !l.running {
		l.running = true
		go l.run()
	}
	l.mu.Unlock()

	timer := time.NewTimer(l.timeout)
	defer timer.Stop()
	select {
	case a := <-r.done:
		return a.body, a.err
	case <-l.ctx.Done():
		l.forget(r)
		return nil, ErrClosed
	case <-ctx.Done():
		l.forget(r)
		return nil, fmt.Errorf("%w: %w", ErrNoAnswer, ctx.Err())
	case <-timer.C:
		l.forget(r)
		l.mu.Lock()
		defer l.mu.Unlock()
		// A server that said nothing all this time may be gone without a word.
		if l.connection != nil && l.heard.Before(r.asked) {
			l.connection.Close()
		}
		texts := make([]string, len(l.servers))
		for i, server := range l.servers {
			texts[i] = server.text
		}
		return nil, fmt.Errorf("%w from %s within %s", ErrNoAnswer, strings.Join(texts, ", "), l.timeout)
	}
}

func (l *link) forget(r *request) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.waiting, r.number)
}

// send makes a request and puts it on its way. The caller holds the lock.
func (l *link) send(operation uint16, body []byte) *request {
	l.lastNumber++
	frame := make([]byte, headerSize, headerSize+len(body))
	le.PutUint32(frame, magic)
	le.PutUint16(frame[4:], operation)
	le.PutUint64(frame[8:], l.lastNumber)
	le.PutUint32(frame[16:], uint32(len(body)))
	le.PutUint32(frame[20:], crc32.Update(crc32.ChecksumIEEE(frame[:20]), crc32.IEEETable, body))
	frame = append(frame, body...)
	r := &request{number: l.lastNumber, frame: frame, asked: time.Now(), done: make(chan answer, 1)}
	first := len(l.waiting) == 0
	l.waiting[r.number] = r
	if l.connection != nil {
		if first {
			l.bePatient()
		}
		l.post(frame)
	}
	return r
}

func (l *link) post(frames ...[]byte) {
	l.outbox = append(l.outbox, frames...)
	select {
	case l.mail <- struct{}{}:
	default: // it was told already
	}
}

// bePatient gives the server some time from now on: with other servers to turn to, none gets to keep
// the client waiting for long. The caller holds the lock.
func (l *link) bePatient() {
	var until time.Time
	if len(l.servers) > 1 && len(l.waiting) > 0 {
		until = time.Now().Add(l.patience)
	}
	l.connection.SetReadDeadline(until)
}

// run keeps a connection until it breaks and there is nothing to ask.
func (l *link) run() {
	for {
		l.mu.Lock()
		if len(l.waiting) == 0 || l.ctx.Err() != nil {
			l.running = false
			l.mu.Unlock()
			return
		}
		server := l.servers[l.current]
		dialer := net.Dialer{Timeout: l.timeout}
		if len(l.servers) > 1 {
			dialer.Timeout = l.patience
		}
		l.mu.Unlock()

		chosen := false
		if connection, err := dialer.DialContext(l.ctx, "tcp", server.hostPort); err == nil {
			chosen = l.talk(connection)
		}

		l.mu.Lock()
		// When one server says who leads, there is no reason to wait.
		if chosen || len(l.waiting) == 0 {
			l.mu.Unlock()
			continue
		}
		// Another server may answer, or know who leads.
		l.current = (l.current + 1) % len(l.servers)
		pause := l.pause
		// A cluster needs a moment to elect a leader, not longer.
		longest := time.Second
		if len(l.servers) > 1 {
			longest = 200 * time.Millisecond
		}
		l.pause = min(l.pause*2, longest)
		l.mu.Unlock()
		select {
		case <-time.After(pause):
		case <-l.ctx.Done():
		}
	}
}

// talk asks and listens until the connection ends. It answers whether the next one goes to a server
// that was just chosen.
func (l *link) talk(connection net.Conn) (chosen bool) {
	mail := make(chan struct{}, 1)
	written := make(chan struct{})
	gone := make(chan struct{})
	stop := context.AfterFunc(l.ctx, func() { connection.Close() })

	l.mu.Lock()
	l.connection, l.mail, l.outbox = connection, mail, nil
	// Whatever has no answer yet goes (again), in the same order. Ids make that harmless.
	numbers := make([]uint64, 0, len(l.waiting))
	for number := range l.waiting {
		numbers = append(numbers, number)
	}
	slices.Sort(numbers)
	for _, number := range numbers {
		l.post(l.waiting[number].frame)
	}
	l.bePatient()
	l.mu.Unlock()

	defer func() {
		stop()
		l.mu.Lock()
		l.connection, l.outbox = nil, nil
		// It was only to be sure. The next server will be asked again.
		delete(l.waiting, l.learning)
		l.mu.Unlock()
		close(gone)
		connection.Close()
		<-written
	}()

	go func() {
		defer close(written)
		for {
			select {
			case <-mail:
			case <-gone:
				return
			}
			l.mu.Lock()
			frames := net.Buffers(l.outbox)
			l.outbox = nil
			l.mu.Unlock()
			if _, err := frames.WriteTo(connection); err != nil {
				connection.Close() // which ends the reading too
				return
			}
		}
	}()

	reader := bufio.NewReaderSize(listener{l, connection}, 1<<16)
	var header [headerSize]byte
	for {
		if _, err := io.ReadFull(reader, header[:]); err != nil {
			return false
		}
		length := le.Uint32(header[16:])
		if le.Uint32(header[:]) != magic || length > maxBody {
			return false // and ask again
		}
		body := make([]byte, length)
		if _, err := io.ReadFull(reader, body); err != nil {
			return false
		}
		if le.Uint32(header[20:]) != crc32.Update(crc32.ChecksumIEEE(header[:20]), crc32.IEEETable, body) {
			return false
		}
		if ends, chosen := l.receive(le.Uint64(header[8:]), le.Uint16(header[6:]), body); ends {
			return chosen
		}
	}
}

// listener notes when something arrives.
type listener struct {
	link       *link
	connection net.Conn
}

func (r listener) Read(b []byte) (int, error) {
	n, err := r.connection.Read(b)
	if n > 0 {
		r.link.mu.Lock()
		r.link.heard = time.Now()
		r.link.bePatient()
		r.link.mu.Unlock()
	}
	return n, err
}

func (l *link) receive(number uint64, status uint16, body []byte) (ends, chosen bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if number == 0 {
		// Zero is for all: the server is about to hang up.
		for _, r := range l.waiting {
			r.done <- answer{err: errorOf(status)}
		}
		clear(l.waiting)
		return true, false
	}
	r := l.waiting[number]
	if r == nil {
		return false, false // it came too late
	}
	if status == statusNotLeader {
		// Nothing was changed, and the request goes to the leader instead.
		return true, l.followLeader(string(body))
	}
	delete(l.waiting, number)
	if len(l.waiting) == 0 {
		l.bePatient() // there is nothing to wait for now
	}
	l.pause = firstPause
	if number == l.learning {
		if status == statusOk {
			l.know(readServers(body))
		}
		return false, false
	}
	if status == statusOk {
		r.done <- answer{body: body}
	} else {
		r.done <- answer{err: errorOf(status)}
	}
	// So that the client still finds the cluster when all servers that it was told of are gone.
	if now := time.Now(); len(l.given) > 1 && now.Sub(l.learned) >= l.learn {
		l.learned = now
		l.learning = l.send(opServers, nil).number
	}
	return false, false
}

// followLeader turns to the server that leads the cluster, which the one that was asked may have
// named. The caller holds the lock.
func (l *link) followLeader(text string) bool {
	leader, err := parseAddress(text)
	if err != nil {
		return false
	}
	// It may be one that was added to the cluster since.
	i := l.find(leader)
	if i < 0 {
		i = len(l.servers)
		l.servers = append(l.servers, leader)
	}
	if i == l.current {
		return false
	}
	l.current = i
	return true
}

// know replaces what the client has learned of the cluster. The caller holds the lock.
func (l *link) know(servers []Server) {
	here := l.servers[l.current]
	l.servers = slices.Clone(l.given)
	for _, server := range servers {
		if one, err := parseAddress(server.Address); err == nil && l.find(one) < 0 {
			l.servers = append(l.servers, one)
		}
	}
	if l.find(here) < 0 {
		l.servers = append(l.servers, here)
	}
	l.current = l.find(here)
}

func (l *link) find(one address) int {
	return slices.IndexFunc(l.servers, func(server address) bool { return server.hostPort == one.hostPort })
}
