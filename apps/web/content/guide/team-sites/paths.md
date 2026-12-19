---
title: One site, a Path per ticket
part: team-sites
order: 10
summary: Publish a folder per ticket into one team site, each with its own versions and owners.
requires: [paths]
sources: [apps/api/src/paths.ts, apps/api/src/publication.ts, packages/shared/src/publish-path.ts, packages/shared/src/limits.ts, apps/cli/src/commands/paths.ts, apps/web/src/pages/Path.tsx, apps/web/src/components/site/Path*.tsx, apps/web/src/components/site/SitePaths.tsx, packages/shared/src/mcp-tools.ts, packages/shared/src/mcp/**, apps/web/src/lib/site-tabs.ts, packages/shared/src/deletion.ts, apps/api/src/target.ts, apps/api/src/deletion.ts]
verified: a9fee33
---

A team site holds many pieces of work in one place: a plan per ticket, a report per week. Each
piece is a **Path**: a top-level folder of the site, such as `/PAY-412/`, published on its own. A
Path has its own versions, rollback, owners and publishers, so teammates (and their agents) can
publish different Paths at the same time without getting in each other's way.

Who can open a Path is the site's, so you set access once for the whole team. Publishing a Path
never touches the site's own pages or any other Path. A Path is served at
`{{instance:site:payments-plans}}/PAY-412/`.

## In your assistant

- "Publish this plan to `payments-plans` as `PAY-412`."
- "What Paths are on `payments-plans`?"
- "Roll `PAY-412` on `payments-plans` back to the previous version."

The first publish to a folder makes the Path, and you own it. If the site doesn't exist yet, it is
made too, with a home page that lists its Paths. To add owners or publishers to one Path, use the
command line or the web app.

## On the command line

Publish a folder as a Path with `--path`. It needs `--name`, the site to publish into:

```sh
fling deploy ./plan --name payments-plans --path PAY-412
```

Manage a site's Paths:

```sh
fling paths payments-plans                          # every Path: folder, title, version, state, updated; how many are live
fling versions payments-plans --path PAY-412        # the Path's own versions
fling rollback payments-plans <versionId> --path PAY-412
fling owners payments-plans --path PAY-412 --add cat@example.com
fling publishers payments-plans --path PAY-412 --add bob@example.com
fling pull payments-plans ./plan --path PAY-412     # its files, to change and publish back
fling paths archive payments-plans PAY-412          # take it off the site, keep its versions
fling paths unarchive payments-plans PAY-412
fling paths delete payments-plans PAY-412           # asks first unless --yes
```

Name the folder after the ticket (`PAY-412`, `gh-1234`), not after a person.

## In the web app

Open the site from **Sites** and choose its **Versions** tab. Its **Paths** section lists each Path with its title, address and
when it last changed, with <!-- requires: comments -->**Review** and <!-- /requires -->**View**
buttons. A long list gets a search box and a sort order.

Click a Path's folder to open its own page. There you can:

- see its **Versions**<!-- requires: suggestEdits -->, with the suggested edits each took in or
  rejected<!-- /requires -->, and **Restore** an earlier one;
- change its **Owners and publishers**;
- **Archive…** it (its address returns 404, its versions are kept) or **Delete…** it, in the
  **Danger zone**.<!-- requires: recoverableDeletes --> An admin can restore a deleted
  Path.<!-- /requires -->

## Who can do what

- The site's owners own every Path too.
- A Path's own owners and publishers can publish it and roll it back. Its owners can also change its
  owners and publishers, and archive or delete it. Rolling back an archived Path keeps it archived:
  only its owners take it out of the archive.
- The site's publishers can make new Paths, but can't publish to a Path someone else owns.
<!-- requires: suggestEdits -->
- Who can [suggest edits](/guide/feedback/suggested-edits) is the site's: a Path has no setting
  of its own. The suggestions on a Path's pages go to the Path's owners and publishers to take in, and the
  site's owners.
<!-- /requires -->

## When it goes wrong

- **`path_not_yours`**: someone else's Path is at that folder. Ask one of its owners to make you a
  publisher of it, or publish to another folder.
- **"path must be one top-level folder"**: a Path is one folder. `reports/2026` is refused: publish
  `reports` with `2026/` inside it.
- **`base_changed`**: another publish to the same Path went live first. The command line tries once
  more on its own; otherwise publish again.
- **`paths_block_hidden`**: you published the site's own files under a folder that is a Path, and
  the Path hides them. Publish them to the Path instead, or leave them out.
<!-- requires: servers -->
- **`server_on_path`**: a Path can't have a [site server](/guide/servers/what-is-a-site-server).
  Publish the server to the site itself.
- **`path_conflict`**: the site has a server, which answers at `/api/`, so a Path can't be called
  `api`; or a server can't be published onto a site that has an `api` Path. Use another folder.
<!-- /requires -->
- **`owner_only`**: the Path is archived, and only its owners can bring it back.
- **`too_large`, "has … live Paths, the most this Fling allows"**: the site already has as many
  live Paths as {{instance:name}} allows ({{fact:paths-per-site}}). Archive one you no longer need
  (`fling paths archive <site> <folder>`) and publish again, or publish to an existing Path. Your
  assistant lists the oldest and asks you before it archives anything. Bringing back an archived
  Path is refused the same way.

## Good to know

- A site can have up to {{fact:paths-per-site}} live Paths on {{instance:name}}. A live Path is
  published and not archived; archived Paths don't count. {{fact:max-paths}} is the most any
  Fling allows, and an instance may set a lower number. A site can keep up to {{fact:max-paths}}
  Paths in all, archived ones included, and a Path's folder name can be up to
  {{fact:max-folder}} characters.
- A Path's title is the title of its home page.
- The site's home page can list its Paths: see [The Paths block](/guide/team-sites/paths-block).
<!-- requires: metrics -->
- A Path has no metrics of its own: it counts in the site's [metrics](/guide/publish/metrics).
<!-- /requires -->
<!-- requires: forms -->
- [Forms](/guide/feedback/forms) belong to the whole site, not to a Path. Publish them with the
  site's own pages.
<!-- /requires -->
