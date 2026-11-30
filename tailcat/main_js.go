//go:build js && wasm

// unaws's tailcat listener, for js/wasm (it runs in a Web Worker: see
// web/src/tailcat-worker.ts). The page becomes a tailcat server: a client
// that knows its address ("tailcat forward <addr> 9297", or the unaws helper
// with --tailcat) reaches it over Tailscale's relays, with no account and no
// control plane. Every TCP port is offered to JavaScript, which decides what
// to do with it (the emulator, a database, or unaws's multiplexed port).
//
//	unawsTailcat.serve({keyJSON, onConn}) -> Promise<{addr, keyJSON}>
//	  onConn(port, conn): conn = {read() -> Promise<Uint8Array|null>, write(u8) -> Promise, end(), close()}
//	unawsTailcat.close() -> Promise
//
// keyJSON is the server identity (key, pre-shared key, pinned relay region);
// pass it back to keep the same address across reloads.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"sync"
	"syscall/js"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/types/logger"
)

var (
	mu  sync.Mutex
	srv *tailcat.Server
)

func main() {
	api := js.Global().Get("Object").New()
	api.Set("serve", js.FuncOf(serve))
	api.Set("close", js.FuncOf(func(js.Value, []js.Value) any {
		return promise(func() (any, error) { stop(); return js.Undefined(), nil })
	}))
	js.Global().Set("unawsTailcat", api)
	select {}
}

func stop() {
	mu.Lock()
	s := srv
	srv = nil
	mu.Unlock()
	if s != nil {
		s.Close()
	}
}

func serve(_ js.Value, args []js.Value) any {
	if len(args) != 1 || args[0].Type() != js.TypeObject {
		return rejected(errors.New("serve requires an options object"))
	}
	o := args[0]
	onConn := o.Get("onConn")
	keyJSON := ""
	if v := o.Get("keyJSON"); v.Type() == js.TypeString {
		keyJSON = v.String()
	}
	if onConn.Type() != js.TypeFunction {
		return rejected(errors.New("onConn is required"))
	}
	return promise(func() (any, error) {
		stop()
		pk := &tailcat.PrivateKey{}
		if keyJSON != "" {
			if err := json.Unmarshal([]byte(keyJSON), pk); err != nil {
				return nil, fmt.Errorf("invalid key: %w", err)
			}
		} else {
			pk = tailcat.NewPrivateKey()
			pk.Public.RegionID = -1 // the nearest relay, pinned below
		}
		if pk.Public.PresharedKey.IsZero() {
			pk.Public.PresharedKey = tailcat.NewPresharedKey()
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		ci := pk.Public
		if err := ci.Expand(ctx, tailcat.ExpandForServer, tailcat.DERPMapURL(tailcat.DefaultDERPMapURL)); err != nil {
			return nil, fmt.Errorf("could not reach the relay network: %w", err)
		}
		reg := ci.Region[0]
		pk.Public.RegionID = reg.RegionID
		out, err := json.Marshal(pk)
		if err != nil {
			return nil, err
		}
		s := &tailcat.Server{
			Key: pk.Private, PresharedKey: pk.Public.PresharedKey, Logf: logger.Discard, Region: reg,
			// The address is the secret: whoever has it may connect (like a bearer token).
			OnTCP: func(port uint16) func(net.Conn) {
				return func(c net.Conn) { handle(onConn, int(port), c) }
			},
		}
		if err := s.Start(); err != nil {
			return nil, fmt.Errorf("start: %w", err)
		}
		mu.Lock()
		srv = s
		mu.Unlock()
		return map[string]any{"addr": string(pk.Public.Addr()), "keyJSON": string(out)}, nil
	})
}

// handle offers one connection to JavaScript and keeps it open until JS
// closes it or the peer goes away.
func handle(onConn js.Value, port int, c net.Conn) {
	done := make(chan struct{})
	var once sync.Once
	finish := func() { once.Do(func() { c.Close(); close(done) }) }
	h := js.Global().Get("Object").New()
	read := js.FuncOf(func(js.Value, []js.Value) any {
		return promise(func() (any, error) {
			buf := make([]byte, 64<<10)
			n, err := c.Read(buf)
			if n > 0 {
				u8 := js.Global().Get("Uint8Array").New(n)
				js.CopyBytesToJS(u8, buf[:n])
				return u8, nil
			}
			if err != nil {
				return js.Null(), nil
			}
			return js.Global().Get("Uint8Array").New(0), nil
		})
	})
	write := js.FuncOf(func(_ js.Value, a []js.Value) any {
		if len(a) != 1 {
			return rejected(errors.New("write(u8)"))
		}
		b := make([]byte, a[0].Get("length").Int())
		js.CopyBytesToGo(b, a[0])
		return promise(func() (any, error) {
			if _, err := c.Write(b); err != nil {
				return nil, err
			}
			return js.Undefined(), nil
		})
	})
	cl := js.FuncOf(func(js.Value, []js.Value) any { go finish(); return nil })
	// end: no more data from us (TCP FIN); the peer may still send.
	end := js.FuncOf(func(js.Value, []js.Value) any {
		go func() {
			if cw, ok := c.(interface{ CloseWrite() error }); ok {
				cw.CloseWrite()
			} else {
				finish()
			}
		}()
		return nil
	})
	h.Set("read", read)
	h.Set("write", write)
	h.Set("end", end)
	h.Set("close", cl)
	onConn.Invoke(port, h)
	<-done
	// Calls still in flight hold their own Promises; the functions can go.
	time.AfterFunc(time.Second, func() { read.Release(); write.Release(); end.Release(); cl.Release() })
}

func promise(f func() (any, error)) js.Value {
	exec := js.FuncOf(func(_ js.Value, a []js.Value) any {
		resolve, reject := a[0], a[1]
		go func() {
			if r, err := f(); err != nil {
				reject.Invoke(js.Global().Get("Error").New(err.Error()))
			} else {
				resolve.Invoke(r)
			}
		}()
		return nil
	})
	defer exec.Release()
	return js.Global().Get("Promise").New(exec)
}

func rejected(err error) js.Value {
	return js.Global().Get("Promise").Call("reject", js.Global().Get("Error").New(err.Error()))
}
