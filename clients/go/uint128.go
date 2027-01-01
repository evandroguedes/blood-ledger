package tigerblood

import (
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"math/big"
	"math/bits"
	"sync"
	"time"
)

// Uint128 is a whole number from 0 to 2^128 - 1, as ids and amounts are. Make one with [U128],
// [ParseUint128] or [Uint128FromBig]. Two can be compared with ==.
type Uint128 struct {
	Lo, Hi uint64
}

// PostAll, as the amount of a post, stands for everything that was reserved.
var PostAll = Uint128{^uint64(0), ^uint64(0)}

// U128 makes a Uint128 of an ordinary number.
func U128(n uint64) Uint128 { return Uint128{Lo: n} }

// Uint128FromBig fails when n is negative or has more than 128 bits.
func Uint128FromBig(n *big.Int) (Uint128, error) {
	if n.Sign() < 0 || n.BitLen() > 128 {
		return Uint128{}, fmt.Errorf("not a 128-bit number: %s", n)
	}
	var b [16]byte
	n.FillBytes(b[:])
	return Uint128{Lo: binary.BigEndian.Uint64(b[8:]), Hi: binary.BigEndian.Uint64(b[:8])}, nil
}

// ParseUint128 reads a decimal number.
func ParseUint128(text string) (Uint128, error) {
	n, ok := new(big.Int).SetString(text, 10)
	if !ok {
		return Uint128{}, fmt.Errorf("not a number: %q", text)
	}
	return Uint128FromBig(n)
}

// Big is the number as a [big.Int], to calculate with.
func (u Uint128) Big() *big.Int {
	n := new(big.Int).SetUint64(u.Hi)
	return n.Or(n.Lsh(n, 64), new(big.Int).SetUint64(u.Lo))
}

// Minus is u - v, which may be negative. A balance is one total minus the other:
//
//	balance := account.CreditsPosted.Minus(account.DebitsPosted)
func (u Uint128) Minus(v Uint128) *big.Int { return new(big.Int).Sub(u.Big(), v.Big()) }

// Cmp is -1 when u is less than v, 0 when they are the same, and 1 when u is more.
func (u Uint128) Cmp(v Uint128) int {
	if _, less := bits.Sub64(u.Lo, v.Lo, 0); u.Hi < v.Hi || u.Hi == v.Hi && less == 1 {
		return -1
	}
	if u == v {
		return 0
	}
	return 1
}

// String is the number in decimal.
func (u Uint128) String() string { return u.Big().String() }

// MarshalText makes JSON hold the number as a string, because it may be too large for a JSON number.
func (u Uint128) MarshalText() ([]byte, error) { return []byte(u.String()), nil }

// UnmarshalText reads what MarshalText writes.
func (u *Uint128) UnmarshalText(text []byte) (err error) {
	*u, err = ParseUint128(string(text))
	return err
}

var ids struct {
	sync.Mutex
	time int64
	last Uint128
}

// NewID makes a new unique id. Ids made later are larger, which the ledger stores fastest.
func NewID() Uint128 {
	ids.Lock()
	defer ids.Unlock()
	if now := time.Now().UnixMilli(); now > ids.time {
		ids.time = now
		var b [10]byte
		if _, err := rand.Read(b[:]); err != nil {
			panic("tigerblood: no random numbers: " + err.Error())
		}
		// 48 bits of time, then 80 random ones. The first of those is left free, so that counting up
		// never spills into the time.
		ids.last.Lo = binary.LittleEndian.Uint64(b[:8])
		ids.last.Hi = uint64(now)<<16 | uint64(binary.LittleEndian.Uint16(b[8:])>>1)
	} else {
		var carry uint64
		ids.last.Lo, carry = bits.Add64(ids.last.Lo, 1, 0)
		ids.last.Hi += carry
	}
	return ids.last
}
