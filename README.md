# Arc Treasury DvP Rail

A reference implementation of a permissioned tokenized-security rail on Circle's Arc: an ERC-3643-style token (tTBILL), atomic delivery-versus-payment against USDC, an append-only double-entry book of record in PostgreSQL, and a reconciler that halts operations when chain and ledger disagree.

This is an **unaudited reference implementation**, built as a portfolio and learning project. The token is **unbacked**: there are no Treasury bills behind it, no redemption right, and no offer to anyone.
