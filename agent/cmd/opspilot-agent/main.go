package main

import (
	"context"
	"fmt"
	"github.com/opspilot/opspilot/agent/internal/agent"
	"log"
	"os"
	"os/signal"
	"syscall"
)

func main() {
	// SIGINT/SIGTERM trigger a graceful shutdown: the agent stops its sampler and
	// ping loops, closes the WebSocket cleanly and exits without retrying.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var err error
	switch {
	case len(os.Args) == 1:
		err = agent.RunContext(ctx)
	case len(os.Args) == 2 && os.Args[1] == "enroll":
		err = agent.EnrollOnly()
	default:
		fmt.Fprintln(os.Stderr, "Usage: opspilot-agent [enroll]")
		os.Exit(1)
	}
	if err != nil {
		log.Fatal(err)
	}
}
