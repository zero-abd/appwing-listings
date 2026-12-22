# appwing-listings

The internship listings mirror behind [Appwing](https://appwing.us)'s Open Roles board.

A scheduled GitHub Action here does four things:

1. Fetches a public listings file maintained by a third party.
2. Reads some of the open postings on employers' own careers pages for sponsorship
   barriers, eligibility rules, stated pay and text aimed at AI agents.
3. Compacts the result.
4. Commits two files to the `listings-data` branch.

The schedule asks for a run every 15 minutes. GitHub usually starts about four a day.

Appwing's Cloudflare Worker reads
`https://raw.githubusercontent.com/zero-abd/appwing-listings/listings-data/listings.json`
every minute with a conditional GET.

## How postings are read

Requests identify themselves as `AppwingSponsorshipScanner` and go to one host one at a
time, at least a second apart. A host that refuses or answers with a bot challenge is
left alone for the rest of the run. A posting that could not be read is recorded as
unread, never as having no barrier.

## Configuration

Repository secrets. The first three are required: the job stops and names any that are missing.

| Secret | What it is |
|---|---|
| `LISTINGS_UPSTREAM_URL` | Address of the listings file |
| `LISTINGS_AGGREGATOR_HOSTS` | Hosts whose links are not an employer's own site: bare host names, comma-separated |
| `LISTINGS_TRACKING_VALUES` | Referral values removed from posting links, comma-separated, no quotes |
| `LISTINGS_NEW_GRAD_URL` | Optional. Address of a second file, of full-time roles. Without it only internships are carried |

## Why this is a separate public repository

Parsing a file of 10 MB or more is too much work for the Worker that serves the board, so
that step runs in GitHub Actions, where standard runners are free on public repositories.

## Source of truth

The scripts and the workflow are copies from Appwing's private repository, where they
are tested. Change them there, then copy them here.

- Last copied from Appwing commit: e72fbf3a

## Notes

- GitHub disables scheduled workflows in a public repository after 60 days without
  activity. The mirror's own commits count as activity.
- `sponsorship-scan.json` is the scan cache. Deleting it forces every open posting to be
  read again, which takes several runs.
