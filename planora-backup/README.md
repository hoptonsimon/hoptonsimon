# Planora daily backup

Every night at 02:17 UTC a GitHub Actions job (`.github/workflows/planora-backup.yml`)
reads every table in Planora through the Base44 API and saves it to Azure Blob Storage.
It also saves a copy of every uploaded file the records link to.

## What ends up in the storage container (`planora-backups`)

```
daily/2026-12-19/entities/Client.ndjson.gz   one file per table, one JSON record per line
daily/2026-12-19/manifest.json               row counts, checksums, problems; written last
daily/2026-12-19/files-index.json.gz         original file URL -> stored copy
monthly/2026-12/...                          first good backup of each month
files/<hash>.<ext>                           uploaded files, each stored once
```

**Nothing is ever deleted.** The job only reads from Planora and never deletes anything in
storage: every daily and monthly backup is kept. Each backup is compressed, so storage costs
grow slowly (likely pennies a month). If you want to trim old backups later, that's a separate
decision for you to make in Azure.

## Safety checks (the run fails and GitHub emails you if any of these happen)

- The API key is wrong. Base44 doesn't reject a bad key: it just returns no rows. So the job
  first lists users, which needs a valid key.
- Any table can't be read.
- The backup has no rows at all.
- A table with 10 or more rows has lost more than 20% of them since the last good backup. This
  catches mass deletions. The backup is still saved.

The table list is in `entities.json` (261 tables). Each run also checks the Planora web app
for tables that aren't on that list yet, and backs those up too.

## One-time setup

1. **Azure storage**, in the Azure portal:
   - Create a Storage account: UK South, Standard, *geo-redundant (GRS)*.
   - Under *Data protection*, turn on soft delete for blobs and containers (e.g. 30 days) and
     blob versioning. This means an accidental or malicious delete can be undone.
   - Optional, for the strongest protection: add an immutability (WORM) policy to the
     container, so no one can delete or alter a backup for a fixed period.
   - Under *Security + networking → Access keys*, copy a **Connection string**.
2. **Planora API key**: in the Base44 editor for Planora, open the app's API settings and copy
   the API key.
3. **GitHub secrets**: in this repository go to *Settings → Secrets and variables → Actions →
   New repository secret* and add:
   - `PLANORA_API_KEY`
   - `AZURE_STORAGE_CONNECTION_STRING`

   (Alternatively, instead of the connection string, add `AZURE_STORAGE_CONTAINER_SAS_URL`: a
   SAS URL for an existing container, with read, add, create, write and list permissions. Leave
   out delete: the job never needs it.)
4. Merge this into the repository's default branch, because GitHub only runs scheduled jobs from
   there. Then open *Actions → Planora daily backup → Run workflow* to run the first backup now.

## Restoring

Download the folder for the date you want, then decompress a table:

```bash
gunzip -c Client.ndjson.gz > Client.ndjson
node backup.mjs --restore-check ./2026-12-19   # verify checksums and row counts of a downloaded day
```

Each line is a full record including its `id`, so records can be re-created in Planora, for
example with the Base44 SDK's `bulkCreate`, or compared against live data to undo a bad change.

## Running it by hand

```bash
cd planora-backup && npm ci
PLANORA_API_KEY=... node backup.mjs --local ./out     # writes to a local folder instead of Azure
```
