// Package tigerblood talks to a tiger-blood server, or to a cluster of them. It has no dependencies.
//
// The reference (docs/reference.md) has every field, flag and status.
package tigerblood

import (
	"context"
	"errors"
	"iter"
	"strings"
	"time"
)

// MaxBatch is the most events or ids in one call.
const MaxBatch = 8190

const (
	defaultLimit        = 100
	defaultChangesLimit = 1000
)

// Options for [Connect]. The zero value is fine.
type Options struct {
	// Timeout is how long a request may take. 30 seconds when it is zero. The context of a call can
	// end it earlier.
	Timeout time.Duration
}

// Client talks to a server over one connection, which it opens when needed and opens again when it
// breaks. Any number of goroutines can use one client at the same time, and that is the fastest
// way: the server puts their calls into one batch.
type Client struct{ link *link }

// Connect makes a client for the server at address, such as "127.0.0.1:7171". For a cluster, give the
// addresses of all its servers with commas in between. The client finds the one that leads, and the
// next one when the lead changes hands.
//
// It only fails when address makes no sense: the connection is made by the first call.
func Connect(address string, options ...Options) (*Client, error) {
	timeout := 30 * time.Second
	for _, o := range options {
		if o.Timeout > 0 {
			timeout = o.Timeout
		}
	}
	link, err := newLink(strings.Split(address, ","), timeout)
	if err != nil {
		return nil, err
	}
	return &Client{link}, nil
}

// Close hangs up. Calls that still wait for an answer fail with [ErrClosed].
func (c *Client) Close() { c.link.close() }

// create asks for new events and reads a result for each.
func create[E, R any](ctx context.Context, c *Client, operation uint16, events []E, write func([]byte, *E), read func([]byte) R) ([]R, error) {
	if len(events) > MaxBatch {
		return nil, ErrTooLarge
	}
	body, err := c.link.ask(ctx, operation, writeAll(events, recordSize, write))
	if err != nil {
		return nil, err
	}
	if len(body) != 16*len(events) {
		return nil, ErrBadAnswer
	}
	return readAll(body, 16, read), nil
}

// lookup asks about ids.
func lookup[R any](ctx context.Context, c *Client, operation uint16, ids []Uint128, size int, read func([]byte) R) ([]R, error) {
	if len(ids) > MaxBatch {
		return nil, ErrTooLarge
	}
	return list(ctx, c, operation, writeAll(ids, idSize, writeID), size, read)
}

// list asks for rows.
func list[R any](ctx context.Context, c *Client, operation uint16, request []byte, size int, read func([]byte) R) ([]R, error) {
	body, err := c.link.ask(ctx, operation, request)
	if err != nil {
		return nil, err
	}
	return readAll(body, size, read), nil
}

// inParts asks until it has everything: the server looks at so much for one request and then says
// where to go on.
func inParts[R any](ctx context.Context, c *Client, operation uint16, r Range, write func(Range) []byte, size int, read func([]byte) R) ([]R, error) {
	found := []R{}
	r.Limit = limitOr(r.Limit, defaultLimit)
	for r.Limit > 0 {
		body, err := c.link.ask(ctx, operation, write(r))
		if err != nil {
			return nil, err
		}
		if len(body) < 8 {
			return nil, ErrBadAnswer
		}
		rows := readAll(body[8:], size, read)
		found = append(found, rows...)
		r.Limit -= len(rows)
		next := Timestamp(le.Uint64(body))
		if next == 0 {
			break
		}
		if r.Reversed {
			r.To = next
		} else {
			r.From = next
		}
	}
	return found, nil
}

// limitOr is the limit, or what it is when left out. A negative one asks for nothing.
func limitOr(limit, otherwise int) int {
	if limit == 0 {
		return otherwise
	}
	return max(limit, 0)
}

// CreateAccounts answers a result for each account, in order. Up to [MaxBatch] at once.
func (c *Client) CreateAccounts(ctx context.Context, accounts []Account) ([]AccountResult, error) {
	return create(ctx, c, opCreateAccounts, accounts, writeAccount, readAccountResult)
}

// CreateTransfers answers a result for each transfer, in order. Up to [MaxBatch] at once.
//
// A transfer that is refused is not an error: look at the Status of each result.
func (c *Client) CreateTransfers(ctx context.Context, transfers []Transfer) ([]TransferResult, error) {
	return create(ctx, c, opCreateTransfers, transfers, writeTransfer, readTransferResult)
}

// LookupAccounts leaves out ids that do not exist.
func (c *Client) LookupAccounts(ctx context.Context, ids []Uint128) ([]Account, error) {
	return lookup(ctx, c, opLookupAccounts, ids, recordSize, readAccount)
}

// LookupTransfers leaves out ids that do not exist.
func (c *Client) LookupTransfers(ctx context.Context, ids []Uint128) ([]Transfer, error) {
	return lookup(ctx, c, opLookupTransfers, ids, recordSize, readTransfer)
}

// PendingStatuses answers one status for each id, which is [PendingNotFound] for a transfer that does
// not exist.
func (c *Client) PendingStatuses(ctx context.Context, ids []Uint128) ([]PendingStatus, error) {
	return lookup(ctx, c, opPendingStatuses, ids, 4, readPending)
}

// AccountTransfers answers an account's transfers, newest first. Start with before 0. For the next
// page, pass the last Timestamp you got. A limit of 0 stands for 100.
func (c *Client) AccountTransfers(ctx context.Context, accountID Uint128, before Timestamp, limit int) ([]Transfer, error) {
	request := make([]byte, idSize, 32)
	putU128(request, accountID)
	request = append(request, numbers(uint64(before), uint64(limitOr(limit, defaultLimit)))...)
	return list(ctx, c, opAccountTransfers, request, recordSize, readTransfer)
}

// ListAccounts answers accounts, oldest first, after skipping some. A limit of 0 stands for 100.
func (c *Client) ListAccounts(ctx context.Context, skip, limit int) ([]Account, error) {
	return list(ctx, c, opListAccounts, numbers(uint64(max(skip, 0)), uint64(limitOr(limit, defaultLimit))), recordSize, readAccount)
}

// QueryAccounts answers the accounts that fit, oldest first. For the next page, pass the last
// Timestamp you got, plus one, as From. It is fast with any of the UserData fields. With none of
// them, the server reads everything between From and To.
func (c *Client) QueryAccounts(ctx context.Context, filter Filter) ([]Account, error) {
	return inParts(ctx, c, opQueryAccounts, filter.Range, filter.write, recordSize, readAccount)
}

// QueryTransfers answers the transfers that fit, oldest first. See [Client.QueryAccounts].
func (c *Client) QueryTransfers(ctx context.Context, filter Filter) ([]Transfer, error) {
	return inParts(ctx, c, opQueryTransfers, filter.Range, filter.write, recordSize, readTransfer)
}

// AccountBalances answers what an account with the flag AccountHistory had after each of its
// transfers was made or expired, oldest first. For what it had at some time:
//
//	tigerblood.Range{To: time, Limit: 1, Reversed: true}
func (c *Client) AccountBalances(ctx context.Context, accountID Uint128, part Range) ([]AccountBalance, error) {
	write := func(r Range) []byte {
		request := make([]byte, idSize, 48)
		putU128(request, accountID)
		return append(request, numbers(uint64(r.From), uint64(r.To), uint64(r.Limit), oneIf(r.Reversed))...)
	}
	return inParts(ctx, c, opAccountBalances, part, write, balanceSize, readAccountBalance)
}

// Changes answers what happened after the change at after, oldest first, and up to 2620 at a time.
// For the next ones, pass the last Timestamp you got. None means that nothing else has happened
// yet. A limit of 0 stands for 1000.
func (c *Client) Changes(ctx context.Context, after Timestamp, limit int) ([]Change, error) {
	return list(ctx, c, opChanges, numbers(uint64(after), uint64(limitOr(limit, defaultChangesLimit))), changeSize, readChange)
}

// FollowChanges goes through everything that happened after the change at after, and then through
// everything that happens. When there is nothing new, it asks again after interval, or after half a
// second when that is 0.
//
//	for change, err := range client.FollowChanges(ctx, last, 0) {
//		if err != nil {
//			return err
//		}
//		...
//	}
//
// It goes on until you leave the loop, ctx ends or the client is closed. An error is the last thing
// it gives. That ctx ended or the client was closed is not an error here.
func (c *Client) FollowChanges(ctx context.Context, after Timestamp, interval time.Duration) iter.Seq2[Change, error] {
	if interval <= 0 {
		interval = 500 * time.Millisecond
	}
	return func(yield func(Change, error) bool) {
		// The loop may run more than once, and each starts from the beginning.
		after := after
		for {
			changes, err := c.Changes(ctx, after, 0)
			if ctx.Err() != nil || errors.Is(err, ErrClosed) {
				return
			}
			if err != nil {
				yield(Change{}, err)
				return
			}
			for _, change := range changes {
				if !yield(change, nil) {
					return
				}
				after = change.Timestamp
			}
			if len(changes) > 0 {
				continue
			}
			select {
			case <-time.After(interval):
			case <-ctx.Done():
				return
			case <-c.link.ctx.Done():
				return
			}
		}
	}
}

// Stats answers the server's totals.
func (c *Client) Stats(ctx context.Context) (Stats, error) {
	body, err := c.link.ask(ctx, opStats, nil)
	if err != nil {
		return Stats{}, err
	}
	return readStats(body), nil
}

// Servers answers the servers of the cluster.
func (c *Client) Servers(ctx context.Context) ([]Server, error) {
	body, err := c.link.ask(ctx, opServers, nil)
	return readServers(body), err
}

// AddServer adds a server to the cluster, which will listen at address. It answers its number, and
// all servers. `tiger-blood join` does this and makes the new server's directory too.
func (c *Client) AddServer(ctx context.Context, address string) (number uint64, servers []Server, err error) {
	body, err := c.link.ask(ctx, opAddServer, []byte(address))
	if err != nil {
		return 0, nil, err
	}
	if len(body) < 24 {
		return 0, nil, ErrBadAnswer
	}
	return le.Uint64(body[16:]), readServers(body), nil
}

// RemoveServer removes a server from the cluster for good, and answers who is left.
func (c *Client) RemoveServer(ctx context.Context, number uint64) ([]Server, error) {
	body, err := c.link.ask(ctx, opRemoveServer, numbers(number))
	return readServers(body), err
}
