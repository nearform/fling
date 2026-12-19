---
title: Site data and files
part: servers
order: 35
summary: The documents and files a site's server keeps, and how its owners see, export and clear them.
requires: [siteData]
sources: [apps/api/src/servers/data-api.ts, apps/api/src/policy.ts, apps/api/src/sites.ts, apps/cli/src/commands/data.ts, apps/cli/src/site-data.ts, apps/web/src/components/site/SiteData.tsx, apps/web/src/components/site/SiteDataBrowser.tsx, apps/web/src/lib/site-data.ts, packages/shared/src/site-data.ts, packages/shared/src/site-data-archive.ts, packages/shared/src/mcp/handlers.ts]
verified: a9fee33
---

A site's server can keep **documents** in collections (its `db` helper) and **files** such as
uploaded photos (its `files` helper). They belong to the site, not a version: they stay when you
publish or roll back, and go when the site is deleted for good. A site's owners, and
{{instance:name}}'s admins, can look at what the server has stored, export it, and delete it. An
admin deletes or imports only in the web app: from the command line or an assistant, they can
only look and export. Publishers who aren't owners publish code that uses the data, but don't
read it.

## In your assistant

- "How much data does my-app's server have?"
- "Show me the posts in my-app whose state is pending."
- "Which files has my-app's server stored?"

The assistant reads and changes it with `fling_data`, in Claude Code, Claude Desktop and over the
connector.

## On the command line

```sh
fling data my-app                              # each collection, its size and indexes, and the files
fling data my-app ls posts --where state=live  # documents, by id or by an index
fling data my-app get posts 01JF3KQ8           # one document
fling data my-app files photos/                # the files, by key
fling data my-app export --out my-app.zip      # every document and file, in one zip
fling data my-app import my-app.zip            # write an export back, keeping ids and keys
fling data my-app clear --yes                  # delete every document and file
```

`fling dev` keeps a server's data in the folder's `.fling/` (see
[Try it and publish it](/guide/servers/develop-and-publish#try-it-on-your-computer)). To try a
server on a copy of a site's data, export it and import it there, while `fling dev` isn't running:

```sh
fling data import my-app.zip --to-dev ./my-app    # into fling dev's data in that folder
fling data export --from-dev ./my-app             # fling dev's data, as an export
```

## In the web app

Open the site from **Sites** and choose its **Data** tab, between **Server** and **Settings**. Only
the site's owners and admins see it. It has three sections:

- **Usage**: how much data and how many files the server has stored, each against its quota.
- **Collections**: each collection with its number of documents, its size and its indexes (an
  index still being built says **building**), and **Files** last.
  - Choose a collection to see its documents, a page at a time, each as its first few fields. To find
    documents by an indexed field, pick it in the list above the table and type a value.
  - Click a document to open it below the table: every field by name, a chip on the indexed ones,
    and **open file** beside a value that is one of the site's files. **JSON** shows the document
    as it is stored. **Export collection** downloads the collection's documents, one JSON line
    each.
  - **Files** lists the files by key, with **Download** on each, and **Delete** for those who
    may change the data. Type the start of a key to narrow the list.
- **Export and import**:
  - **Export everything** downloads one zip, the same as `fling data export`. If this page can't
    download a file from where the files are stored, the zip leaves the files out and says so: use
    `fling data export` for those.
  - **Import…** takes an export's zip, or one collection's JSON lines (the collection is named
    after the file; change it before importing). Documents and files with the same id or key are
    replaced.
  - **Clear all data and files…** deletes everything once you type the site's name.

Nothing in the web app edits a document: the site's server decides what its documents look like.
**Delete** on a document or file asks first.<!-- requires: siteRealtime --> Pages watching the
collection hear a document deleted.<!-- /requires -->

## When it goes wrong

- **"No site … whose data you can read"**: there is no site by that name, or you aren't one of its
  owners. Publishers don't see a site's data.
- **"The site is archived: its data is read-only"**: you can look and export, but not delete or
  import, until the site is unarchived.
- **A list by an index answers `index_building`**: the index was added by a recent publish or rollback
  and is still being built. Try again in a few minutes.

## Good to know

- An admin can read any site's data; what an admin reads or changes is recorded in the audit log.
- Clearing keeps the live version's indexes, so the server's lists work as before.
