# SRMD Day 2 · Live deck

Session 2 of the SRMD USA AI Training (**The Seva Detective: Prompt & Context Engineering**) as a live web deck with phone polls.

- **Presenter** (`/present2`) is the deck you share. It shows the slides and runs the polls. Speaker notes appear only when you press `N`.
- **Participants** (`/`) vote on their own phone or laptop. They never see the slides. The poll for the slide on screen shows up on their phone right away.

No database and no npm packages. It needs Node 18 or newer.

## Views

| URL | Who | What |
|---|---|---|
| `/` | Participants | The live poll, if one is open |
| `/present2?key=YOUR_KEY` | Presenter (the window you share) | Full-screen slides with live poll results |

**Presenter keys:** `→` `Space` next · `←` back · `1` `2` `3` add a hand-counted vote (`⇧`+number removes one) · `R` highlight the leading option · `N` speaker notes · `F` full screen · `?` help (also resets the Session 2 votes).

On a poll slide you can also click an option to add a vote, right-click to remove one, or click the number to type a count. Use these for people who typed their answer in the Zoom chat.

## Polls

| After slide | Poll | Options |
|---|---|---|
| Lab 0 · Platform Warm-Up | Were you able to complete Lab 0? | Done · Partly · Stuck |
| Labs 1 and 2 | Were you able to complete Lab 1? | Done · Partly · Stuck |
| Labs 1 and 2 | Were you able to complete Lab 2? | Done · Partly · Stuck |
| Lab 3 · QC Checker Skill | Were you able to complete Lab 3? | Done · Partly · Stuck |
| Case closed | When should we hold Session 3? | Saturday · Tuesday |

A poll opens on phones when its slide is on screen and closes when you move on. Each phone gets one vote per poll and can change it while the poll is open. All poll ids start with `s2-`.

**Before you start, press `?` and choose Reset Session 2 votes** to clear practice votes.

## Slides

The slides are images in `public/slides/s2/` (`p-01.jpg` to `p-21.jpg`), exported from the Session 2 PDF. The poll slides are built in `public/present2.html`. To update a slide, replace its image and push.

## Run locally

```bash
PRESENTER_KEY=choose-a-key npm start   # http://localhost:3000
```

Open `http://localhost:3000/present2?key=choose-a-key`, then open `http://localhost:3000` on your phone (same Wi-Fi, use your laptop's IP) and vote.

## Deploy

### Render

This repo includes a [`render.yaml`](render.yaml) blueprint.

1. In Render: **New → Blueprint** → pick this repo → **Apply**.
2. Render generates a random `PRESENTER_KEY`. Find it under the service's **Environment** tab, or set your own.
3. Present from `https://<your-service>.onrender.com/present2?key=YOUR_KEY`.

Render's free plan sleeps when idle and takes up to a minute to wake. Open the presenter link about 10 minutes before you start.

Votes are kept in memory and saved to `state.json`. On hosts without a persistent disk, a redeploy or restart clears them, so don't redeploy mid-session.

### Cloudflare Workers

`worker/` runs the same API on Cloudflare: the pages come from `public/`, and one Durable Object holds the votes.

```bash
cd worker
npx wrangler secret put PRESENTER_KEY
npx wrangler deploy
```

## Notes

- Without the right key, `/present2` and the slide images answer 403, so the slides and speaker notes stay private. Opening `/present2?key=YOUR_KEY` sets a cookie that lets the slide images load in that browser.
- Anyone with the presenter key can control the deck. Share the audience URL, never the `/present2` link.
- `public/qrcode.js` is qrcode-generator by Kazuhiko Arase (MIT licence).
