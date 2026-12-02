# Plumbline brand sheet

## Name

**Plumbline.** A plumb line is a weight on a string: the tool a builder uses to check whether a wall is true. Plumbline checks whether an off-chain ledger is true to the chain, and stops settlement when it is not.

Written as one word, capital P, lower-case l: Plumbline. Not "PlumbLine", not "Plumb Line".

The name has not been through a trademark search. Do that before using it commercially.

## What it is, in one sentence

Plumbline is a delivery-versus-payment rail for a tokenised Treasury bill that checks its own ledger against the chain and closes the settlement gate when the two disagree.

## Honesty rules

Every public surface (site, PDF, README, token name) says these plainly:

- Proof of concept. Unaudited.
- Arc Testnet only.
- The demo token is unbacked: no Treasury bills behind it, no redemption right, no offer to anyone.

Never describe it as audited, production-ready, regulated, backed or redeemable. Never imply an affiliation with Circle, Arc or any bank.

## Mark

`mark.svg` is a circle split by a vertical line: two halves, the ledger (Slate) and the chain (Chalk), in exact alignment. The gap is the plumb line. `mark-mono.svg` is the single-colour version (it takes `currentColor`).

- Keep clear space around the mark equal to a quarter of its diameter.
- Minimum size 16 px.
- The gap is always vertical. Do not rotate, tilt or mirror the mark, and do not swap the two colours.

## Colour

| Name | Hex | Use |
|---|---|---|
| Plaster | `#EDEFF1` | Page background |
| Slate | `#1B2A3A` | Text, the line |
| Chalk | `#2A63C4` | Links, the chain side, primary actions |
| True | `#1C7A54` | Gate open, MATCH |
| Break | `#BF3A2B` | Gate closed, BREAK |

True and Break are status colours. They are never used as decoration, so that green and red always mean the gate.

## Type

- **Archivo** (variable). Headlines at width 112, weight 620. Body at normal width, weight 400.
- **JetBrains Mono** for terminal output, addresses and amounts only. It is not used for labels.

## Voice

Plain and specific. Say what the system refuses, not what it "empowers". Prefer the concrete number or the exact error to an adjective. Amounts are exact integers; never round them in copy.
