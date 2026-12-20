---
"@iln/indexer": patch
---

Fix `paginateAll` to follow a valid `_links.next` continuation link even when the current page returns zero records. Previously an empty page immediately terminated iteration, truncating event history at sparse mid-stream pages. Adds a visited-URL guard to prevent infinite loops on repeated hrefs.
