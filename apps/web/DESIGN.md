---
name: POS-COA
description: An engraved ledger in ivory and midnight navy. The public page shows it off, the app works with it.
colors:
  ivory: "#f5f0e6"
  paper: "#fffdf8"
  sunk: "#f0eadd"
  midnight: "#0c1730"
  navy: "#15233f"
  slate: "#515d76"
  pale: "#aab6cd"
  mist: "#dfe2e6"
  line: "#ddd6c7"
  edge: "#8a8f9c"
  blue: "#2f4fc0"
  sky: "#93abec"
  good: "#1f6547"
  warn: "#80530a"
  error: "#a5301d"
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
  page:
    fontFamily: "Hedvig Letters Serif, Georgia, serif"
    fontSize: "1.75rem"
    fontWeight: 400
  app:
    fontFamily: "Host Grotesk, system-ui, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 400
    lineHeight: 1.5
  data:
    fontFamily: "Spline Sans Mono, ui-monospace, monospace"
    fontSize: "0.875rem"
rounded:
  sm: "3px"
spacing:
  gutter: "clamp(1rem, 3vw, 2.25rem)"
  part: "1.25rem"
components:
  button-primary:
    backgroundColor: "{colors.midnight}"
    textColor: "{colors.ivory}"
    rounded: "{rounded.sm}"
    height: "2.5rem"
  button:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.midnight}"
    rounded: "{rounded.sm}"
    height: "2.5rem"
  input:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.midnight}"
    rounded: "{rounded.sm}"
    height: "2.5rem"
---

## Overview

One identity, two surfaces.

- The **public page** (`src/landing.css`, inside `.landing`) persuades. It is always light and has compositions of its own.
- The **app** (`src/style.css`, inside `.app`) is for work. It follows the light or dark setting of the device and is denser, calmer and the same on every screen.

`src/theme.css` has the fonts, and the colors and sizes of the app. Take colors from its tokens, never as a value in a rule. Printed receipts use neither: they keep the font of the system, in black on white.

## Colors

Ivory is the ground, paper the sheets on it, midnight the ink. The menu and the total at the till are midnight in both themes.

| Token | For |
|---|---|
| `--ground`, `--panel`, `--sunk`, `--raised` | Surfaces, from back to front. `--sunk` also marks what belongs to the row above it |
| `--ink`, `--slate` | Text, and quiet text. Nothing is quieter than slate |
| `--line`, `--edge` | Lines that separate, and borders of controls |
| `--action` | The one button that saves, posts or sells |
| `--accent`, `--accent-soft` | Links, focus, chosen rows, bars of a chart |
| `--good`, `--warn`, `--error`, each with `-soft` | States. Always with a word or a shape |

Blue stays rare. Debit and credit are told apart by side, not by color.

## Typography

Hedvig Letters Serif is for the name of the screen only, and for headlines on the public page. Host Grotesk does everything else. Spline Sans Mono is for amounts, quantities in columns, document numbers and codes, with digits of equal width. Sizes: `--small`, `--text`, `--large`, `--title`, `--page`.

## Layout

- **Shell** (`shell.tsx`): the menu at the left, a bar that says where you are, then the page, at most 76rem wide. Below 64rem the menu slides in.
- **Order of a screen:** name and related screens, one sentence of help, the form for something new, the search, the list.
- **Documents** share their columns over the whole list: what it is, status, date, amount, actions. Below 72rem the date goes under the name. Below 48rem everything stacks and the amount stays at the right.
- **Reports** stand beside the choice of report from 90rem, and below it on smaller screens, so that the widest table has room.

## Elevation & Depth

A sheet has a one-pixel line and a shadow that is barely there. Only what lies over the page, such as a message or the menu on a phone, has a deep one.

## Shapes

Radius 3px. Lines are 1px, those of a T-account 2px. Final totals stand on a double rule.

## Components

- **Parts of a screen** (`ui.tsx`): `PageHead`, `Find`, `Status`, `DocumentState`, `Empty`, `More`. Use these before making something new.
- **Status:** a ring waits, a dot is done, a dash was undone. Always with its word.
- **Buttons:** filled for the one main step, an outline for the others, only text for what undoes. In a list, `next` is filled and `undo` is text.
- **Lists:** `ul.records`, with `docs` for documents. Lines of a document are `table.lines` on `--sunk`.
- **Tables:** words left, numbers right. Subtotals have one rule, the last total two. A table that is too wide scrolls inside its sheet.
- **Messages:** what worked shows at the lower right and leaves by itself. What failed stays until it is solved.
- **Overview** (`overview.tsx`): what needs attention first, then result, week and balance, then lists. The balance is a T-account. Each part loads and fails on its own.
- **Chart:** one kind, bars of one color with their values above them, and a table for who cannot see them.
- **Till** (`pos.tsx`): the scanner has the focus, lines at the left, the total and payment at the right, where they stay in view. Below 64rem they come after the lines. Steppers and tiles are made for fingers.
- **Icons** (`icons.tsx`): lines of 1.6px on a grid of 24. Only in the menu and where they replace or speed up a word.

On the public page also:

- **Seal:** fine lines like those of a banknote, bent by the amounts of an entry. Only on midnight or navy, and never in the app.
- **Plate, score and stairs:** a document and its entry, the week as a table, documents that step down.
- **Header:** cells of a ruled line. Its lower edge fills from both sides and meets at the end of the page.

## Motion

In the app only changes of state move, in 150 to 220ms. On the public page movement shows where an amount comes from. Without motion everything is simply there.

## Do's and Don'ts

- Do look at every change in both themes, both languages, and at 390, 820 and 1280px.
- Do keep targets at least 24px high, and 36px where people use fingers.
- Do take every figure on the public page from `src/landing-week.ts`, which follows `docs/pilot.md`.
- Don't use the serif for amounts, buttons or labels in the app.
- Don't show a number that has no endpoint, and don't make rows of cards with one number each.
- Don't use small labels above headings, gradients, or color alone.

## Before T47

What the app had, and why it changed: the font of the system and one blue (`#1d4ed8`) that the public page did not have; about 30 links in one line as a menu; a start page with one sentence; statuses as words in the middle of a sentence; lists whose dates and amounts did not line up; and a search, an empty list and "Show more" that each screen made for itself.
