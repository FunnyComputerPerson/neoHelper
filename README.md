# NEO Open Day helper

A Tampermonkey userscript that walks Oracle iRecruitment ("NEO") through the UTS Domestic
Recruitment Open Day process: attach candidates to a vacancy, then create and submit their casual
offers. Built for casual staff to use on the day, with a panel that says in plain words what is
about to happen before it happens.

UTS Domestic Recruitment · Dacheng.Gu@uts.edu.au

This repository holds the script and nothing else. Development lives elsewhere.

## Installing it

1. Install the **Tampermonkey** extension in Chrome or Edge.
2. Click **[neo-open-day.user.js](../../raw/main/neo-open-day.user.js)** — Tampermonkey will offer
   to install it.
3. Open NEO and go to **Manage or Attach Applicant**. The panel appears at the top right.

Installed this way it updates itself when a new version is published here. To take an update
straight away rather than waiting, open the Tampermonkey dashboard and choose
**Check for userscript updates**.

## What it does

- Import a list of candidate emails, pick the vacancy, and choose how much you want it to do:
  attach only, offers only, or both.
- **Manual** fills the offer fields and highlights the next button, but never clicks. **Semi-auto**
  clicks through every page and then stops at the final Send offer so a human makes the last click.
  **Full auto** does the lot, behind a three-second confirm that lists every candidate and every
  field value first.
- It works out for itself what has already been done, by reading NEO's own applicant list — anyone
  already attached is marked as such, and anyone NEO already shows an offer against is left alone.
  So a run picks itself up after a closed browser, an expired login, or a handover to a different
  machine.
- If NEO describes somebody in words the script does not recognise, it stops on that person, records
  exactly what NEO said, and leaves them for a human. It does not guess.
- The list saves itself to your Downloads as an Excel spreadsheet, with dropdowns, so the approving
  manager can change a value by picking from a list. Load that file back in to carry on from it.

## Before you use it on real people

This script clicks real buttons in a real HR system and sends real employment offers to real
students. **There is no undo.**

- Start in **Semi-auto**, on one or two candidates, and watch what it does.
- Semi-auto always stops at the final Send offer. You make that click.
- Full auto asks first, listing every candidate and every value, with a three-second countdown
  before the button unlocks.
- If it says it does not recognise something, believe it. It is designed to stop rather than guess.

## Reporting a problem

Open an [issue](../../issues), or email the address above. If it did something unexpected during a
run, the panel's **Log** and the saved spreadsheet together say what happened and when.

## Licence

Not yet decided. Until one is added, all rights are reserved and this is published for use by UTS
Domestic Recruitment rather than for reuse elsewhere.
