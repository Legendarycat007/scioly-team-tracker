# Scioly Team Tracker

**Live site:** https://scioly-team-tracker.netlify.app/ · **Guide:** [PDF](docs/guide.pdf) ([LaTeX source](docs/guide.tex))

A website for Science Olympiad coaches and captains. Upload a tournament's full results, and it shows how **your** teams placed in every event, tracks each student over the season, and suggests roster swaps (15 people per team, events have to fit).

- **Setup:** your school name, number of teams, and who does each event (paste it from a spreadsheet, a doc or a text message).
- **Results:** drop in the whole tournament's results CSV; your teams are picked out automatically.
- **Teams:** rosters, averages and best places.
- **Suggested Changes:** ranked swap and chain-swap options, using placements and head-to-head results between your own teams.

## Accounts and sharing

A **school** holds one shared copy of the data. A coach creates it with an email account and gets a 6-letter join code. Everyone else can join with just that code and their name (no account needed — a guest login in that browser, which they can later turn into a full account), or with an account of their own. Changes save automatically and show up for everyone. You can also use the tracker without an account, in which case data stays in that browser.

## Running your own copy

1. **Database:** create a free project at [supabase.com](https://supabase.com). Open **SQL Editor → New query**, paste all of [`supabase/schema.sql`](supabase/schema.sql), and click **Run**.
2. **Keys:** in Supabase **Project Settings → API**, copy the **Project URL** and the **anon public** key into [`config.js`](config.js). The anon key is meant to be public; the database rules decide who can see what.
3. **Sign-in links:** in Supabase **Authentication → URL Configuration**, set **Site URL** to where the site is hosted (e.g. `https://scioly-team-tracker.netlify.app/`) and add it under **Redirect URLs**.
4. **Join with code:** in Supabase **Authentication → Sign In / Providers**, turn on **Allow anonymous sign-ins**. (Optional but recommended: turn on CAPTCHA protection under **Attack Protection** to stop bots creating guest logins.)
5. **Hosting:** it's a static site (`index.html`, `cloud.js`, `config.js`) with no build step. Any static host works; this one uses Netlify (import the GitHub repo, leave build settings empty).

## How data is protected

Every table uses Postgres row-level security: you can only read a school's data if you're a member of it, and saves go through a function that checks membership and a version number, so two people editing at once can't silently overwrite each other.
