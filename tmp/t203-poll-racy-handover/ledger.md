# Ledger: t203-poll-racy-handover

## poll handover

- LoopFd handOver may not call into the core: swapToPoll_ has moved backend_ out; a final drain reaching takeBatch_ crashed (SIGSEGV) a gitTracked watcher whose unread .gitignore moved the tracked set (fix check 113853 P0)
- The racy cutoff is the loop time noted at each read of fd_ (uv_now; uv_hrtime on the start pool thread): no syscall per read; queued events at the swap are dropped, as on the base
