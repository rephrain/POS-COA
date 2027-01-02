---
name: POS-COA
description: The app is plain and quiet. The public page is an engraved ledger in ivory and midnight navy.
colors:
  ivory: "#f5f0e6"
  paper: "#fffdf8"
  midnight: "#0c1730"
  navy: "#15233f"
  slate: "#515d76"
  pale: "#aab6cd"
  mist: "#dfe2e6"
  line: "#d6cfc0"
  rule: "#2b3a58"
  blue: "#2f4fc0"
  sky: "#93abec"
  app-accent: "#1d4ed8"
typography:
  display:
    fontFamily: "Hedvig Letters Serif, Georgia, serif"
    fontSize: "clamp(2.75rem, 7.6vw, 6rem)"
    fontWeight: 400
    lineHeight: 0.98
    letterSpacing: "-0.03em"
  headline:
    fontFamily: "Hedvig Letters Serif, Georgia, serif"
    fontSize: "clamp(2.375rem, 5.3vw, 5rem)"
    fontWeight: 400
    lineHeight: 1.02
    letterSpacing: "-0.022em"
  body:
    fontFamily: "Host Grotesk, system-ui, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 400
    lineHeight: 1.55
  data:
    fontFamily: "Spline Sans Mono, ui-monospace, monospace"
    fontSize: "0.9375rem"
    letterSpacing: "-0.02em"
  app:
    fontFamily: "system-ui, sans-serif"
    fontSize: "1rem"
    lineHeight: 1.5
rounded:
  sm: "3px"
  app: "0.5rem"
spacing:
  gutter: "clamp(1.25rem, 3.4vw, 3.5rem)"
  section: "clamp(5.5rem, 11vw, 10.5rem)"
components:
  action:
    backgroundColor: "{colors.midnight}"
    textColor: "{colors.ivory}"
    rounded: "{rounded.sm}"
    padding: "0 1.25rem"
    height: "3.5rem"
  action-hover:
    backgroundColor: "{colors.blue}"
  action-on-midnight:
    backgroundColor: "{colors.ivory}"
    textColor: "{colors.midnight}"
---

## Overview

There are two surfaces. The **app** (`src/style.css`) follows the light or dark setting of the device, uses the font of the system and has one accent. The **public page** (`src/landing.css`, all inside `.landing`) is always light: ivory paper, and midnight fields for what the books do. Only the illustration of the till shows the look of the app on the page.

## Colors

Ivory is the ground and midnight the ink. Midnight also fills whole fields: the plate of the opening, the week, the posting rules and the end. Mist is the ground of purchasing. Slate is the second voice of a headline and of small text. Blue is rare: an amount on its way, what is still open, a reversal. Sky is blue on midnight.

Debit is ivory and credit is sky on midnight, everywhere, and never by color alone: debit is also filled and left, credit hollow and right.

## Typography

Hedvig Letters Serif speaks: headlines, names of documents, and single large amounts. It has one weight, so size and slate make the steps. Host Grotesk explains. Spline Sans Mono is only for data: amounts in columns, document numbers, dates. Amounts stand at the right.

## Layout

Columns are unequal, and each section has its own composition: a screen that runs in from the edge, a register, stairs of documents, steps along the whole width, two stacks of equal height. At most 94rem wide, but fields and some pictures reach the edge. Below 82rem the columns tighten, below 70rem words stand above their picture and the menu folds, below 45rem everything is one column and the score is a map without names.

## Elevation & Depth

Paper lies on midnight with one soft shadow below it. Everything else is flat and parted by one-pixel lines.

## Shapes

Radius 3px. Rules of a T-account are 2px. Totals stand on a double rule.

## Components

- **Seal:** fine lines like those of a banknote, bent by the amounts of an entry, so each entry has its own. Debits and credits are two sets that turn against each other. Only on midnight or navy.
- **Plate:** a document, what it changes in the shop, and its entry, joined by threads from each amount to its column. Choosing an event moves the amounts.
- **Score:** events across, accounts down, as a real table. Each column is a button.
- **T-account:** debit left, credit right, in this order everywhere.
- **Header:** cells of a ruled line. Its lower edge fills from both sides and meets at the end of the page.

## Motion

Movement shows where something comes from: amounts move to their side, a receipt leaves the printer, documents step down from one another. The page never plays the week by itself. Without motion everything is simply there.

## Do's and Don'ts

- Do take every figure from `src/landing-week.ts`, which follows `docs/pilot.md`.
- Do write both languages for every text, and look at both.
- Don't show charts, screens or numbers that the app does not have as if they were its screens.
- Don't put text on the lines of a seal. Its middle is free.
- Don't use small labels above headings, gradients, or rounded cards in rows.
- Don't use the fonts or the filled fields of the public page in the app.
