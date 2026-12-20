---
"@iln/react": patch
---

Stop `useAuctionRate` from polling when the invoice is in a terminal state (Paid, Defaulted, Expired, Cancelled) or has no active Dutch auction. The `refetchInterval` callback returns `false` for those cases; active auctions retain the configured interval. Manual `refetch()` remains available. Exports `shouldStopPolling()` for direct unit testing.
