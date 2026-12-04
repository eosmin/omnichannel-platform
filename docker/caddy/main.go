// The reverse proxy of the server: Caddy with its standard modules and no other, as its own cmd/caddy/main.go makes it.
// Built here so that the versions of its dependencies are ours to raise (go.mod; go.sum holds the checksum of each module):
// the official binary waits for a release of Caddy to take a fix of one of them.
package main

import (
	caddycmd "github.com/caddyserver/caddy/v2/cmd"
	_ "github.com/caddyserver/caddy/v2/modules/standard"
)

func main() {
	caddycmd.Main()
}
