---
name: POS-COA
description: The app is plain and quiet. The public page is one T-account on cobalt.
colors:
  ink: "#0b1220"
  soft: "#475069"
  line: "#d8deea"
  mist: "#f2f5fb"
  paper: "#ffffff"
  cobalt: "#1d4ed8"
  cobalt-deep: "#173fb2"
  on-cobalt: "#dbe5ff"
typography:
  display:
    fontFamily: "Host Grotesk, system-ui, sans-serif"
    fontSize: "clamp(2.5rem, 6.1vw, 4.75rem)"
    fontWeight: 600
    lineHeight: 1.02
    letterSpacing: "-0.04em"
  headline:
    fontFamily: "Host Grotesk, system-ui, sans-serif"
    fontSize: "clamp(2rem, 4.2vw, 3.25rem)"
    fontWeight: 600
    lineHeight: 1.08
    letterSpacing: "-0.035em"
  body:
    fontFamily: "Host Grotesk, system-ui, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 400
    lineHeight: 1.55
  app:
    fontFamily: "system-ui, sans-serif"
    fontSize: "1rem"
    lineHeight: 1.5
rounded:
  md: "0.5rem"
spacing:
  gutter: "clamp(1.25rem, 4vw, 3rem)"
  section: "clamp(5rem, 10vw, 8.5rem)"
components:
  action:
    backgroundColor: "{colors.cobalt}"
    textColor: "{colors.paper}"
    rounded: "{rounded.md}"
    padding: "0 1.25rem"
    height: "3rem"
  action-hover:
    backgroundColor: "{colors.cobalt-deep}"
  action-second:
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    height: "3rem"
---

## Overview

There are two surfaces. The **app** (`src/style.css`) follows the light or dark setting of the device, uses the font of the system and has one accent. The **public page** (`src/landing.css`, all inside `.landing`) is always light, because its sheets are paper. They share the cobalt, the corner radius and the height of controls.

## Colors

Cobalt is the accent of both. In the app it marks actions. On the public page it also fills whole fields, twice: behind the first example and at the end. Ink fills one field, the posting rules. Everything else is paper or mist. In dark mode the app uses `#93b4ff` for its accent.

Shares of a total use four steps of cobalt, dark to light, each with its name and amount beside it.

## Typography

Host Grotesk is only for the public page. Amounts always have tabular figures and stand at the right.

## Layout

At most 76rem wide. Below 64rem the menu folds and words stand above their illustration. Below 48rem everything is one column, and the two sides of a sheet stand one above the other.

## Elevation & Depth

Flat. Illustrations of the app have a one-pixel line and one soft shadow below.

## Shapes

One radius, 0.5rem. The rules of a T-account are 2px in ink. Totals stand on a double rule.

## Components

- **Sheet:** the document at the left of the rule, its entry at the right. Choosing an event moves its amounts from one side to the other. This is the only large motion, and it is off for people who ask for less.
- **T-account:** debit left, credit right, in this order everywhere.
- **Screen:** an illustration of a screen of the app, with the name the app gives it.

## Do's and Don'ts

- Do take every figure from `docs/pilot.md`.
- Do write both languages for every text.
- Don't show charts, screens or numbers that the app does not have.
- Don't use the font or the filled fields of the public page in the app.
