package tigerblood

// For the tests: real servers, on directories of their own. Build the program first, in the main folder:
//
//	blood build tiger_blood.main -o tiger-blood

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const mainFolder = "../.."

func program() string {
	if path := os.Getenv("TIGER_BLOOD"); path != "" {
		return path
	}
	path, _ := filepath.Abs(mainFolder + "/tiger-blood")
	return path
}

func must[T any](value T, err error) T {
	if err != nil {
		panic(err)
	}
	return value
}

// running is a server that runs.
type running struct {
	command *exec.Cmd
	address string
	ended   chan struct{}
}

var listening = regexp.MustCompile(`listening on (127\.0\.0\.1:\d+)`)

func start(directory string, options ...string) (*running, error) {
	command := exec.Command(program(), append([]string{"serve", directory, "--cache", "128"}, options...)...)
	stderr, err := command.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := command.Start(); err != nil {
		return nil, err
	}
	s := &running{command: command, ended: make(chan struct{})}
	said := bufio.NewReader(stderr)
	var all string
	for s.address == "" {
		line, err := said.ReadString('\n')
		all += line
		if match := listening.FindStringSubmatch(line); match != nil {
			s.address = match[1]
		} else if err != nil {
			command.Wait()
			return nil, fmt.Errorf("the server did not start: %s", all)
		}
	}
	go func() {
		io.Copy(io.Discard, said)
		command.Wait()
		close(s.ended)
	}()
	return s, nil
}

func (s *running) stop(how syscall.Signal) int {
	s.command.Process.Signal(how)
	<-s.ended
	return s.command.ProcessState.ExitCode()
}

func serve(t *testing.T, directory, address string) *running {
	t.Helper()
	s, err := start(directory, "--listen", address)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.stop(syscall.SIGKILL) })
	return s
}

func connect(t *testing.T, address string, options ...Options) *Client {
	t.Helper()
	c, err := Connect(address, options...)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

// oneServer starts a server and a client of it.
func oneServer(t *testing.T) (*Client, *running, string) {
	t.Helper()
	directory := filepath.Join(t.TempDir(), "bank")
	s := serve(t, directory, "127.0.0.1:0")
	return connect(t, s.address), s, directory
}

func freeAddress() string {
	probe := must(net.Listen("tcp", "127.0.0.1:0"))
	defer probe.Close()
	return probe.Addr().String()
}

func command(t *testing.T, arguments ...string) string {
	t.Helper()
	out, err := exec.Command(program(), arguments...).CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %v: %s", arguments, err, out)
	}
	return string(out)
}

type cluster struct {
	t         *testing.T
	directory string
	first     []string // the addresses that it began with
	addresses []string
	running   []*running
}

func aCluster(t *testing.T, count int) *cluster {
	t.Helper()
	c := &cluster{t: t, directory: t.TempDir(), running: make([]*running, count)}
	for i := range count {
		c.addresses = append(c.addresses, freeAddress())
		command(t, "format", c.path(i), "--replica", strconv.Itoa(i), "--replicas", strconv.Itoa(count))
	}
	c.first = c.addresses
	t.Cleanup(func() {
		for i := range c.running {
			c.stop(i)
		}
	})
	var all sync.WaitGroup
	for i := range count {
		all.Add(1)
		go func() {
			defer all.Done()
			c.start(i)
		}()
	}
	all.Wait()
	return c
}

func (c *cluster) path(i int) string { return filepath.Join(c.directory, strconv.Itoa(i)) }

func (c *cluster) start(i int) {
	options := []string{"--election-timeout", "300"}
	// A server that was added later knows the others from the cluster itself.
	if i < len(c.first) {
		options = append(options, "--cluster", strings.Join(c.first, ","))
	}
	s, err := start(c.path(i), options...)
	if err != nil {
		c.t.Error(err)
		return
	}
	c.running[i] = s
}

func (c *cluster) stop(i int) {
	if s := c.running[i]; s != nil {
		s.stop(syscall.SIGKILL)
		c.running[i] = nil
	}
}

func (c *cluster) alive() string {
	var all []string
	for i, s := range c.running {
		if s != nil {
			all = append(all, c.addresses[i])
		}
	}
	return strings.Join(all, ",")
}

func (c *cluster) add() int {
	i := len(c.addresses)
	address := freeAddress()
	command(c.t, "join", c.path(i), "--cluster", c.alive(), "--address", address)
	c.addresses = append(c.addresses, address)
	c.running = append(c.running, nil)
	c.start(i)
	return i
}

// leader waits until a server leads.
func (c *cluster) leader() int {
	for range 300 {
		for i, s := range c.running {
			if s == nil {
				continue
			}
			one := must(Connect(c.addresses[i], Options{Timeout: time.Second}))
			stats, err := one.Stats(context.Background())
			one.Close()
			if err == nil && stats.Role == RoleLeader {
				return i
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	c.t.Error("nobody leads")
	return 0
}
