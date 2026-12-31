# Workout Tracker

Phone-first workout logger. Jared’s push / pull / legs program and Wendy’s 4-day split live in this repo. Switch profiles in the header. Every set is saved on the phone first, then synced live to a Google Sheet when sync is connected. The Calendar tab shows weekly and monthly days trained, and Today lists strength goals you can tick off.

Live site (after GitHub Pages deploy): `https://<your-github-username>.github.io/workout-tracker/`

## Live sync to Google Sheets

Each set you log is sent to a Google Sheet within a few seconds. With no signal, changes wait on the phone and go up when it is back online. The **Data** button in the header shows the sync state.

One-time setup:

1. Create a Google Sheet, then **Extensions → Apps Script**. Replace `Code.gs` with [`apps-script/Code.gs`](apps-script/Code.gs) and save.
2. Choose `setup` in the function menu and press **Run**. Approve access. The execution log prints your **sync password** and the Sheet gets `Workouts`, `Sets` and `Milestones` tabs.
3. **Deploy → New deployment → Web app**. Execute as **Me**, access **Anyone**. Copy the web app URL.
4. In the app: **Data → Live sync**, paste the URL and password, press **Connect**. All history on the phone is uploaded.
5. For the second phone, press **Copy setup link for another phone** and open that link on it. The link holds the password, so send it only to yourself.

After changing the script, use **Deploy → Manage deployments → Edit → New version** so the URL stays the same.

The Sheet holds:

- `Workouts`: one row per session (day, start, finish, duration, set count, volume)
- `Sets`: one row per set (exercise, weight, reps, estimated 1RM, rest)
- `Milestones`: goal checklist state per profile
- `Steps`: daily step totals from Apple Health (one row per day)

The phone stays the source of truth. Editing rows in the Sheet does not change the app, and the next sync of that workout overwrites its rows.

### Restoring a phone

Connecting a phone (by form or setup link) pulls back any workouts in the Sheet that the phone is missing. **Data → Restore from Sheet** does the same at any time. Restore only adds: it never changes or removes what is already on the phone, and it skips workouts you deleted on the phone that have not synced yet.

The **Export JSON** button is separate. It saves a file to the phone and does not upload anything; the Sheet is updated automatically as you log.

## Steps from Apple Health

A web app can't read Apple Health, so an iPhone Shortcut does it: it reads today's steps from Health, sends them to your Apps Script, and reminds you if you're under 10,000. The app shows the numbers on Train and Calendar.

**1. Update the script (once).** Paste the latest [`apps-script/Code.gs`](apps-script/Code.gs) into the Sheet's Apps Script, save, then **Deploy → Manage deployments → Edit → New version**. This adds the `Steps` tab and the `Deload` column.

**2. Get your Shortcut link.** In the app, pick your profile, then **Data → Copy [name]'s Shortcut Link**. The link names the profile (`profile=jared` or `profile=wendy`), so steps land on the right person. The link holds a separate *steps password*. It can only add step counts and can't read your workouts. It ends in `&days=`.

**3. Build the Shortcut** (Shortcuts app → **+**, name it `Log Steps`):

1. **Find Health Samples**: *Type* is *Steps*, *Start Date* is *Today*.
2. **Calculate Statistics**: *Sum* of the Health Samples. Then **Round Number** to *Ones Place*.
3. **Date** (Current Date) → **Format Date**: *Custom*, format `yyyy-MM-dd`.
4. **Text**: paste the copied link, then add `Formatted Date`, a colon `:`, and `Rounded Number`. It looks like `…&days=2026-12-18:6240`.
5. **Get Contents of URL**: the Text (method GET).
6. **If** `Rounded Number` *is less than* `10000`:
   - **Calculate**: `10000 − Rounded Number`
   - **Show Notification**: `Rounded Number steps, Calculation Result to go. A 30-min walk is about 3,500.`
   - **End If**

Run it once by hand. It should come back with `"ok":true`, and **Data → Fetch Steps Now** in the app should show today's count.

Check the number against the Health app's Steps for today. If you wear the Garmin and Garmin Connect writes to Apple Health, adding up raw samples can double-count the phone and the watch. If the Shortcut's number is higher than Health's, add a filter to step 1: *Source* is your iPhone (or *Connect* for the Garmin), whichever matches Health.

**4. Automate it.** Shortcuts → **Automation → + → Time of Day**:

- **7:00 PM**, Daily, **Run Immediately** (turn off *Notify When Run*) → Run Shortcut `Log Steps`. This is your evening step reminder.
- **11:55 PM**, Daily, Run Immediately → a copy of `Log Steps` with the **If** block removed (`Log Steps (quiet)`). It records the day's final count without a late alert.

**Wendy (or anyone else on the app):** do steps 2–4 on *her* iPhone with Wendy's profile selected, because the Shortcut reads the Health data of the phone it runs on. Connect her phone to the Sheet first, either with **Copy Setup Link for Another Phone** from your phone or by entering the URL and sync password. Her steps show on her Train tab and Calendar. She has no dated plan, so she sees steps only, with no deload weeks or stretch list.

If the phone was off at 11:55 PM, that day keeps its 7 PM count. Run the Shortcut by hand before midnight to update it.

## Connect GitHub and publish

1. Install [GitHub CLI](https://cli.github.com/) if `gh` is not already on your PATH.
2. Log in: `gh auth login --hostname github.com --git-protocol https --web`
3. From this folder run `powershell -File scripts/publish.ps1`

That creates the public `workout-tracker` repo, pushes `main`, and turns on GitHub Pages.

## Use on your phone

1. Open the live URL on Wi‑Fi once.
2. **iPhone:** Share → Add to Home Screen.
3. **Android:** Chrome menu → Install app / Add to Home Screen.
4. After the first load, the app works offline in the gym.

### Rest timer alert

When rest is over the app plays a chime and flashes the screen. It only works while the app is open on screen; an iPhone can't alert from a locked phone or from another app. The iPhone's silent switch may mute the chime, but the flash still shows. The screen stays on during rest and can sleep again once you skip rest or end the workout.

## What stays private

GitHub hosts the app and the programs (`data/*/program.json`, `PROGRAM.md`). Lift history lives in IndexedDB on the phone and in your private Google Sheet. The sync URL and password are stored only on the phones, never in the repo. **Data → Export JSON** still makes a backup file; do not commit it unless you want the numbers public.

## Local development

```bash
npm install
npm run dev
npm test
```

## Edit the plan

- [`data/jared/program.json`](data/jared/program.json) — Jared’s days, exercises, rest, progression increments
- [`data/jared/milestones.json`](data/jared/milestones.json) — Jared’s goal checklist
- [`data/wendy/program.json`](data/wendy/program.json) — Wendy’s 4-day split
- [`PROGRAM.md`](PROGRAM.md) — readable version of Jared’s split

Push to `main` and GitHub Actions tests and republishes the site.
