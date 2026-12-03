# REU Finder

Type a major. The site searches the web (Tavily), has Cohere turn the pages into a table of REU programs, and remembers what it finds. Visitors get a small free allowance on your keys, or they can add their own free keys for unlimited use.

## Install (about 5 minutes, no command line)

1. **Make a GitHub repo.** Create a new public repository, then **Add file, Upload files**, and drag in everything from this folder (the `public` folder, `worker.js`, `wrangler.toml`, `.dev.vars.example`, `README.md`). Commit.
2. **Click this link** with your details filled in:
   `https://deploy.workers.cloudflare.com/?url=https://github.com/YOUR-USER/YOUR-REPO`
   Log in to Cloudflare (free). It creates the storage for you and asks for four values:
   - `COHERE_KEY`: from dashboard.cohere.com, API keys
   - `TAVILY_KEY`: from app.tavily.com
   - `SALT`: type any long random text
   - `ADMIN_KEY`: the password for your admin page (pick something long)
3. **Open your site.** Cloudflare shows its address (like `https://reu-finder.you.workers.dev`). Done. Your admin dashboard is at the same address plus `/admin.html`. Every time you change a file in the repo, it redeploys on its own.

If the page asks for keys instead of showing "Free plan", the secrets were not set. In Cloudflare, open the Worker, then **Settings, Variables and Secrets**, add the four values, and reload.

**Only want the no-server version?** Upload just `public/index.html` to a repo and turn on **Settings, Pages**. Every visitor then uses their own keys, and the page detects that automatically.

## Admin dashboard

Open `/admin.html` on your site and enter `ADMIN_KEY`. It shows searches, passes and people (all time, today, last 30 days), a daily chart, the month's budget used, how often people hit their limits, failed passes, and the most-searched majors, with CSV export. It only counts free-plan use, because visitors using their own keys never pass through your Worker. Ten wrong passwords lock that IP out for 15 minutes.

## Free-plan limits (50 users)

Both free plans reset monthly: Tavily gives 1,000 credits (a basic search costs 1), and Cohere trial keys give 1,000 calls and 20 chat calls a minute. One pass is 1 Tavily search plus 1 Cohere call.

| Step | Result |
| --- | --- |
| Keep 5% in reserve (1,000 x 0.95) | 950 passes a month for the whole site |
| Split across 50 people | 19 passes per IP per month |
| A full search is 6 passes | about 3 full searches per person per month |
| Daily cap | 6 passes (one full search a day) |
| Site-wide per-minute cap | 18, under Cohere's 20 |

These are constants at the top of `worker.js`; change `USERS` and the rest recalculates.

- Limits are per IP address (stored as a salted hash). People on one campus network or household share an allowance.
- A VPN can reset one person's allowance, but the 950-pass site cap still protects your quota.
- Counters can drift by a pass or two in bursts, which the reserve absorbs.
- Trial Cohere keys are meant for evaluation, not production use.
- If searches fail with a model error, add a `MODEL` variable to the Worker with a model your Cohere account lists.

## Optional: save postings to a Google Sheet

Create a Sheet, then **Extensions, Apps Script**, and paste:

```js
function doPost(e) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  const last = sh.getLastRow();
  const have = new Set(last ? sh.getRange(1, 1, last, 1).getValues().flat() : []);
  const rows = JSON.parse(e.postData.contents).rows.filter(r => !have.has(r.id));
  if (rows.length) sh.getRange(last + 1, 1, rows.length, 2).setValues(rows.map(r => [r.id, r.json]));
  return ContentService.createTextOutput('ok');
}
function doGet() {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
  const last = sh.getLastRow();
  const out = last ? sh.getRange(1, 2, last, 1).getValues().flat().map(j => JSON.parse(j)) : [];
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}
```

Deploy it as a **Web app** (execute as you, access Anyone) and paste the URL into the site's **Settings**.
