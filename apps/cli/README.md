# @nearform/fling

Fling a folder of static files at your Fling server and get a stable link back:

```
https://<name>.<your sites domain>
```

Site names are one global namespace per server, first come first served. Sites are private to
people signed in to that Fling by default. Share links make them viewable by anyone who has the
link.

> **Upgrading from 0.2?** The CLI no longer has a built-in server. If you were logged in with 0.2
> it carries on with the server you logged in to. Otherwise (or on a new machine) run
> `fling login <url>` once with your Fling's address. See the
> [changelog](https://github.com/nearform/fling/blob/main/CHANGELOG.md).

## Install

Node 22 or later.

```sh
npm install -g @nearform/fling   # then: fling …
# or run without installing:
npx @nearform/fling …
```

## Set up

```sh
fling setup https://fling.example.com   # your Fling's address; later runs can leave it out
```

This does everything a new machine needs:

1. **Signs you in.** The CLI reads the server's `/.well-known/fling` (its name, where its sites
   live, how people sign in) and remembers it. Your browser opens for sign-in (on a Fling with two
   sign-in providers, its login page, to choose one) and an API key is
   stored in `~/.fling/config.json` (mode 0600). The key lasts while you use it: one unused for
   90 days (or the server's `API_KEY_IDLE_DAYS`) stops working, and `fling login` makes a new
   one. This is skipped if you're already signed in.
   The server becomes your current one; logins to other Flings are kept.
   When you are already signed in, it reads the server's `/.well-known/fling` again, so the CLI
   knows the release it runs now.
2. **Adds Fling to Claude Code.** If `claude` is on your PATH, setup installs the Fling plugin
   (skill + MCP server) from the `nearform/fling` marketplace. `--scope project|local` installs it
   for this project only (default `user`). When the plugin is already installed, setup refreshes
   it instead (`claude plugin marketplace update fling`, then `claude plugin update fling@fling`)
   and says which version it went from and to; restart Claude Code (or run `/reload-plugins`)
   after an update. A refresh that fails is reported and leaves the installed plugin as it was;
   it doesn't fail setup.
3. **Adds Fling to Claude Desktop.** If Claude Desktop is installed (macOS, Windows), setup
   downloads the `fling.mcpb` attached to the CLI's own version's GitHub Release (never the
   server's copy) and opens it, and Claude Desktop asks you to confirm. The extension shares the
   CLI's logins, so it knows the Fling you set up. Running setup again updates an older extension
   in place.

When it finishes, setup prints the address of the server's user guide (`<server>/guide`): how
every feature works from an assistant, the command line and the web app.

On a terminal it asks before installing the plugin and before step 3. With `--yes` it does them
without asking. Refreshing an installed plugin needs no question.

### Staying up to date

Every Fling publishes the release it runs (`release` in `/.well-known/fling`). After a command, when
the server it used runs a newer release than the CLI, the CLI prints one line on stderr:

```
▲ Fling 0.9.0 is out (this CLI is 0.8.0). Update: npm i -g @nearform/fling@latest && fling setup
```

It compares with the metadata the CLI already holds, so it never makes a request of its own. The
stored release stays current because every server response says which release the server runs (the
`Fling-Release` header): when it differs from the stored one, the CLI stores the new release. That
needs both the server and the CLI on a release after 0.8.0; with an older server, the stored release
changes only at sign-in, when `fling setup` reads the metadata again, and when a command needs a
feature the stored copy lacks. It says it at most once a day per server, remembering when in
`update-check.json` in the config directory. It says nothing under `--json`, when stderr isn't a
terminal, when `CI` is set, or when `FLING_NO_UPDATE_CHECK` is set (to anything). A server older
than the CLI says nothing either. The MCP server tells Claude instead (see [Claude Code plugin and
MCP](#claude-code-plugin-and-mcp)).

### When something doesn't work

`fling doctor` checks the setup and prints one line per check, `✔` ok, `▲` warning or `✖` problem,
each warning and problem with its fix:

- **CLI:** its version, Node.js against the versions it supports, the latest version on npm
  (skipped when npm can't be reached), and whether `fling` on your PATH is this CLI.
- **Config:** where it lives (`FLING_CONFIG_DIR`), whether the config file is private (mode 0600:
  it holds your API keys), and whether `FLING_URL` or `FLING_API_KEY` is in effect (named, never
  shown).
- **Each Fling** you signed in to, the current one marked: whether its `/.well-known/fling`
  answers, the release it runs against the CLI's, whether your API key is still accepted, and the
  features it reports.
- **Claude Code:** `claude` on your PATH, the Fling plugin (installed, enabled, its version against
  the CLI's) and the `fling` marketplace.
- **Claude Desktop:** whether the extension is installed, enabled, and its version.

It only reads: it changes nothing, and each request has a short timeout. `--json` prints
`{ ok, checks: [{ area, id, status, message, fix?, server? }] }`. The exit code is 1 when any check
is a problem.

To sign in only, use `fling login <url>` (the URL is remembered: later `fling login` needs none).
There is no default server: until you log in, commands say to run `fling login <url>`.
`fling whoami` shows who you are and which server is current. For CI, set `FLING_URL` and
`FLING_API_KEY` instead.

### Several Flings

The CLI remembers every Fling you sign in to, each with its own key, and uses the current one.
`fling login <url>` or `fling setup <url>` adds a Fling (or signs in to it again) and makes it
current; the others stay signed in.

```sh
fling use                              # list them: * marks the current one, with its name and your email
fling use other.example.com            # switch: a full address, its host, or the start of it
fling --server other.example.com ls    # one command against another Fling, with its own key
```

`FLING_URL` picks a Fling the same way for every command run with it, and `FLING_API_KEY`
overrides the stored key of the Fling `FLING_URL` names (without `FLING_URL`, the current one). It
is never sent to any other address: `--server`, a pulled folder's link or the MCP's `server`
argument naming another Fling use that Fling's own stored key. `fling logout` removes the current Fling's key and keeps it current (a
bare `fling login` signs in again); `fling logout <url>` signs out of another Fling and forgets
it.

## Deploy

```sh
npm run build
fling deploy ./dist                        # name generated from the project, e.g. rocketpod-docs; you confirm it
fling deploy ./dist --name my-app          # → https://my-app.<your sites domain>
fling deploy ./dist --name my-app --spa    # client-side routing: unknown paths serve index.html
fling deploy ./dist --access members       # a new site everyone signed in can open
fling deploy ./dist --access people --add bob@example.com   # only you and Bob
fling deploy ./dist --access public        # no sign-in needed to view
fling deploy ./dist --yes                  # never prompt (CI): use the generated name as is
fling deploy                               # deploys the current folder
fling deploy "Pitch Deck.html"             # a single page, served as index.html → pitch-deck
fling deploy site.zip                      # a zip of a site: extracted, a single top folder unwrapped
fling deploy diagram.svg                   # any other file, next to a generated page that shows it
```

`fling <path>` is short for `fling deploy <path>` when the path exists, so `fling ./dist` works.
An existing path wins over a command of the same name. Bare `fling` prints help.

What you can fling:

- **A folder**, as is.
- **A single `.html`/`.htm` file**, served as the site's `index.html`.
- **A `.zip`**: extracted (paths that would escape the folder are refused), `__MACOSX/` and dotfiles
  skipped (dotfiles such as `.env` are listed), and a single top-level folder unwrapped.
- **A single Markdown file** (`.md`, `.markdown`), on a Fling that renders Markdown (the
  `markdown` capability): its rendered page is the site's home page.
- **Any other file** (`.pdf`, `.svg`, `.png`…), served next to a small generated `index.html`
  that shows it (images, PDF, video, audio) or links to it.

A file's default site name comes from its name, without the extension or a browser's ` (1)`
duplicate suffix: `Pitch Deck (1).html` → `pitch-deck`. Folders use the naming rules below.

The path must exist where you give it. The CLI doesn't look for files elsewhere (the MCP server
does; see below).

- Re-fling to update. Identical content is a no-op, and content you deployed before is restored
  instantly without uploading.
- **Publish one folder of a site as its Path** with `--path` (and `--name`): `fling deploy ./plan
  --name payments-plans --path PAY-412` serves the plan at `https://payments-plans.<sites
  domain>/PAY-412/`. A Path is one top-level folder with its own versions, rollback, owners and
  publishers; publishing it never touches the rest of the site or its other Paths, so teammates
  publishing different Paths never collide. The first publish makes the Path, with you as its
  owner. `--path` takes one folder: nested folders (`reports/2026`) are refused, so publish them as
  part of their top-level folder. A folder pulled with `fling pull --path` deploys back to its
  Path. On a Fling without path publishing (`pathPublish`) the CLI refuses rather than replace the
  whole site. See [Paths](#paths).
- **Change a site you can open** with `fling pull <name> [dir]`: it downloads the current version
  into `dir` (default `./<name>`) with a site link, `.fling-site.json`, naming the server, the site
  and the version pulled. `fling deploy <dir>` then publishes to that site on that version and
  uploads only what changed (`3 changed, 1 removed`). If someone published the site since you
  pulled, it stops (`base_changed`) rather than overwrite their work: pull again into another
  folder and redo your change, or `fling deploy <dir> --force` to replace what they published.
  `--path <folder>` pulls one of the site's Paths, its files at the top of `dir`; `--version-id
  <id>` another version (owners and publishers). Anyone signed in who can open the site may pull it; only its owners and publishers
  may deploy. A folder that isn't empty needs `--force`. On a Fling without the `pull` capability
  the CLI says so. For an owner or publisher, the pull splices in the edits people suggested on the
  review page and lists them (`Took in 3 suggestions by Ana (1 stale, left out)`); deploying the
  folder takes them in. `--no-suggestions` writes the published files. See
  [Suggested edits](#suggested-edits).
- **Fling never publishes dotfiles, gitignored files, secret files (keys, certs, credentials) or
  files that contain secrets; it stops and tells you which file and line.** There is no flag to
  override this, and the server enforces it too.
  - Dotfiles and dot-folders (`.env`, `.dev.vars`, `.npmrc`, `.git/`, `.well-known/`…) are skipped,
    and the output lists what was skipped (`skipped` in `--json`). A path you give that goes through
    a dot-folder (`~/.ssh/…`; only the part below the folder you are in counts) or into the CLI's
    config folder (`~/.fling`, which holds your API keys) is refused.
  - Gitignored files are skipped. When the folder you fling is itself gitignored (the usual
    `dist/` or `build/`), only the `.gitignore` files inside it apply.
  - Secret files by name (`*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_rsa`…,
    `credentials(.json)`, `*service-account*.json`, `*.tfstate`, `*.tfvars`, `secrets.json/yml`,
    `*.kdbx`, `wp-config.php`) stop the fling.
  - Files that contain a secret (private keys, Fling API keys, AWS / GitHub / npm / Slack / Stripe /
    OpenAI / Anthropic / SendGrid / Azure keys and tokens, Google OAuth client secrets, database URLs with a
    password) stop the fling with the file, line and kind of secret (never the secret itself).
    Remove the secret (and rotate it if it was ever shared), or add the file to `.flingignore`.
- `node_modules` and anything listed in a `.flingignore` (gitignore syntax) are skipped too.
  Symlinks pointing outside the folder are never followed.
- Limits are 25 MB per file, 100 MB per deploy and 5,000 files.
- Absolute asset paths (`/assets/x.js`) work because each site has its own subdomain.

### Site names

Names use lowercase letters, digits and single hyphens, up to 50 characters, and are first come,
first served across everyone. A few (`api`, `www`, `fling`…) are reserved. If a name belongs to
someone else, Fling suggests free ones with your initials appended (`my-app-cc`, `my-app-cc2`…).

Without `--name`, the name is generated from the folder, never from your user name:

1. Find the project root: the nearest folder (this one or above) containing `.git`, otherwise
   `package.json`, `pyproject.toml`, `Cargo.toml` or `go.mod`. The search stops at your home folder.
2. Use the root's folder name plus the folders from the root down, skipping build output
   (`dist`, `build`, `out`, `output`, `public`, `www`, `_site`, `site`, `html`, `static`, `export`,
   `target`), monorepo containers (`apps`, `packages`, `src`, `sites`, `libs`, `projects`,
   `services`), dot-folders (`.vitepress`, `.next`…) and repeats. A `-static`/`-dist`/`-build`/`-out`
   suffix is trimmed (`storybook-static` → `storybook`).
3. With no project root, use the deepest folder that isn't build output.
4. Too long? Middle parts are dropped, then it is truncated.

| Folder | Name |
|---|---|
| `~/work/rocketpod/docs` | `rocketpod-docs` |
| `~/work/myapp/dist` | `myapp` |
| `~/work/mono/apps/web/dist` | `mono-web` |
| `~/work/mono/packages/ui/storybook-static` | `mono-ui-storybook` |
| `~/Downloads/report/dist` (no project) | `report` |

### Prompts

In a terminal, Fling checks the generated name and asks before deploying:

```
fling Site name: rocketpod-docs → https://rocketpod-docs.sites.example.com/  (new)
Use "rocketpod-docs"? [Y/n or type another name]
```

The note says `(new)` or `(updates your existing site)`. If the name is taken it lists suggestions
and offers the first one. Press Enter to accept, type another name to check that one, or `n` to
abort.

If there is no `index.html` at the top (nor, on a Fling that renders Markdown, an `index.md`,
`README.md` or lone `.md` file to serve in its place) it asks:

```
No index.html at the root. [L]ist the HTML pages on a generated index page / [f]ling anyway (the root will 404) / [a]bort
```

**L** (the default, offered when there are `.html` pages) adds a generated `index.html` that links
every HTML page, titled from each page's `<title>`. It is built in memory and uploaded with the
site; your folder is never written to. Without HTML pages the choices are fling anyway or abort
(the default). `--list-html` and `--no-list-html` decide up front.

With `--name` there is no name prompt. With `--yes`, or without a terminal (CI, agents), Fling never
asks: with no `index.html` it generates the listing when there are HTML pages (otherwise it warns),
and a taken name fails (exit 1) with suggestions rather than picking another name — pass `--name`.

## Manage sites

| Command | |
|---|---|
| `fling ls [--archived] [--sort updated\|created\|name]` | your sites, last updated first (`created`: newest first; `name`: A–Z) |
| `fling ls --shared [--sort …]` | the private sites others have shared with you: owner, and how (your address, a group or everyone) |
| `fling ls … --limit <n> [--after <cursor>]` | one page of at most n sites, in the same order, then the command for the next page (`--after` the cursor it prints); without `--limit`, every site |
| `fling info <name>` / `fling versions <name> [--path <folder>]` | details and version history, with who published each version; `--path`: a Path's own versions |
| `fling stats [name]` | how a site is doing (without a name, all your live sites together): views (page loads, where the Fling counts them) and pushes (versions going live) over the last 28 days and 12 months, last viewed and last pushed, and a bar a UTC day; counts only, never who. For its owners and publishers; `--json` for every day, week and month |
| `fling pull <name> [dir] [--path <folder>] [--version-id <id>] [--force]` | download a site's files to change them; `fling deploy <dir>` publishes on the version pulled |
| `fling files <name> [versionId] [--path <folder>]` | the files in the live version (or an earlier one), or a Path's |
| `fling rollback <name> <versionId> [--path <folder>]` | serve an earlier version (of the site, or of one Path) |
| `fling share <name> [--refresh] [--revoke]` | public share link: print or create it, rotate it, or remove it |
| `fling visibility <name> private\|public` | require sign-in, or not (private again: the access it had) |
| `fling access <name> [--only-me \| --members \| --public] [--add <emails>] [--remove <emails>] [--group <slugs>] [--remove-group <slugs>] [--clear]` | who can open a site: only you, listed people and groups, everyone signed in, or anyone |
| `fling owners <name> [--add <emails>] [--remove <emails>] [--set <emails>] [--group <slugs>] [--remove-group <slugs>] [--path <folder>]` | who owns a site (or a Path), or change it |
| `fling publishers <name> [--add …] [--remove …] [--set …] [--group …] [--remove-group …] [--path <folder>]` | who publishes a site (or a Path) without owning it, or change it |
| `fling archive <name>` / `fling unarchive <name>` | take offline and keep the files, or bring back |
| `fling keep <name> [--off]` | keep a site from the archive policy (owners, where the Fling has one); `--off` stops keeping it |
| `fling rm <name> [--yes]` | delete it: its link stops working and the name is freed |

Before a delete, the CLI says whether it can be recovered, from the instance's
`recoverableDeletes` capability: *"Delete pitch-deck? Its link stops working and the name is freed.
An admin can recover it."*, or on a Fling that deletes for good *"…This can't be undone."* Then
*"Deleted pitch-deck. An admin can recover it."* or *"Deleted pitch-deck for good."* `--json`
includes `recoverable`. `fling paths delete` says the same of a Path.

An admin lists what was deleted, and restores it from the web app:

```sh
fling admin deleted              # deleted sites and Paths, newest first, 50 a page: owner, who and when, size kept, Paths
fling admin deleted --oldest     # oldest first
fling admin deleted --all        # every page
fling admin deleted --limit 200 --cursor <cursor>   # a page of 200, from the cursor the last page printed
fling admin deleted pitch-deck   # only that name's deletes and its Paths'
```

It ends with the link to Admin → Deleted (`<your Fling>/admin/deleted`), where an admin restores a
site or a Path, or deletes it for good, from their browser session; the CLI does neither. Anyone else is refused (exit 3).

An admin of the instance can read anyone's site with these commands (`fling info`, `fling files`,
the comments). Changing someone else's site needs the admin's browser session: open it from All
sites in the web app.

### The archive policy

Where the Fling archives the sites nobody uses (its `archivePolicy` capability), a live site nobody
has viewed or published for a while is archived, after its owners are told; an unarchive or a
publish brings it back. Where the Fling deletes too, a site the policy archived is deleted a while
after, warned the same way. An owner exempts a site with `fling keep`:

```sh
fling keep pitch-deck          # never archived for disuse
fling keep pitch-deck --off    # archived like any site again, once nobody uses it
```

`--json` prints the site, with `keep: true` while it is kept. On a Fling without the policy the
command says there is nothing to keep a site from. Only owners keep a site: a publisher is told to
ask one, and an admin to do it from their browser session on the site's page. `fling info` says
what the policy has to say of a site, on its Archiving line: *"Kept: the archive policy never
archives it for disuse"*, *"Archived by the archive policy on …"*, or *"Will be archived on …,
unless someone views or publishes it first, or an owner keeps it"* (*"Will be deleted on …"* for
one it archived), with *"at the earliest"* until its owners have been told. `--json` gives `keep`,
`archivedAt`, `archivedBy` and `archiveDue` (`{ action, at, warned }`).

An admin reads the policy (any admin credential; anyone else is refused, exit 3):

```sh
fling admin archive-policy     # its settings, live or dry run, why it is paused, the next 7 days, what it did lately
```

It ends with the link to Admin → Archive policy (`<your Fling>/admin/archive-policy`), where an
admin turns it live or back to dry run from their browser session; the CLI does neither. `--json`
prints the whole status: `settings`, `live`, `paused`, `preview` and `recent`.

### Who can open a site

Each site has an access level: **only you**, **teams** (groups), **specific people**, **everyone
signed in** to your Fling, or **public**. A new site gets the one you give with `deploy --access
only_me|members|groups|people|public` (with `--add <emails>` and `--group <slugs>` for people and
teams); without it, your Fling's default, which is only you unless it is set up otherwise, and the
deploy says who can open it. A re-deploy never changes it. `fling ls` shows each site's level in
its ACCESS column and `fling info` on its Access line.

`fling access` shows and changes it. `--only-me`, `--members` and `--public` set the level; the
audience options limit the site to listed people and groups (its audience); you, the owner, can
always open it:

```sh
fling access my-app                                   # who can open it now
fling access my-app --only-me                         # nobody else
fling access my-app --members                         # everyone signed in
fling access my-app --add bob@example.com,cat@example.com
fling access my-app --remove bob@example.com
fling access my-app --group design                    # everyone in the design group too
fling access my-app --remove-group design
fling access my-app --clear                           # empty the audience: everyone signed in
fling access my-app --public                          # anyone, no sign-in
```

Addresses are comma-separated or given after `--add` one by one, and each must be one that can sign
in to the Fling. Where the Fling invites people from outside (its `invites` capability), an outside
address is invited as a **guest**: a reviewer who signs in with a link emailed to them and sees only
what is shared with them, marked `(guest)`. You can invite a few new outside addresses a day; past
that, nothing changes and the CLI says so (`too_many_invites`). The same goes for `fling groups
create` and `fling groups add`. Someone who hasn't signed in yet is marked `(hasn't signed in yet)`;
they can open the site once they do. The audience only applies while the site is private: on a public site it is
kept for later and `fling access` says so. A share link still opens a restricted site to anyone who
has it, and `fling access` warns while one exists. Removing someone shuts them out within 5
minutes. `--json` prints the site with its `audience` (`{ emails: [{ email, known, guest? }], groups:
[{ slug, name, size }] }`) and `warnings`; `fling info` shows the same line, and `fling ls --json`
gives each site's `access`, `restricted`, `audienceSize` and `audienceGroups` (how many of those
are groups). A share link opens a site only you can see as well: it is your choice to hand it out.

`fling ls --shared` lists the other side: the private sites of others that name you or a group you
are in, or are open to everyone signed in, with their owner and how they reached you. With `--json`, each is `{ name, url,
reviewUrl?, owner, via: { direct, groups, everyone? }, createdAt, updatedAt }`. Your own sites and public
ones aren't listed.

### Owners and publishers

A site's **owners** are equal: each can publish it, roll it back, change who can open it and its
settings, its owners and publishers, archive and delete it. Its **publishers** can publish and roll
back, and nothing else. Both are people and groups, and only people who can sign in to your Fling
as members (never guests) can hold either:

```sh
fling owners my-app                                   # who owns and publishes it, and your role
fling owners my-app --add cat@example.com             # Cat owns it too
fling owners my-app --remove you@example.com          # hand it over (someone else must own it)
fling publishers my-app --add bob@example.com --group design
fling publishers my-app --remove-group design
fling publishers my-app --set bob@example.com         # exactly these addresses (groups stay)
```

A site always keeps at least one person as an owner, so `--remove` of the last one is refused
(`last_owner`); a group alone never counts. Someone in both lists is an owner. Naming a group
trusts whoever manages it: anyone they add owns or publishes the site too. People you add are told
by email where your Fling sends it. `fling ls` shows your ROLE on each site (owner, publisher, or
admin for an admin's view), and `fling info` its Owners, Publishers and You. As a publisher,
`fling deploy` publishes new content, but can't change the site's access or settings (`--access`,
`--public`, `--spa` that differ: `owner_only`) or bring an archived site back. With `--json`, the
commands print `{ name, role, owners, publishers }`, each list `{ emails: [{ email, known, guest?
}], groups: [{ slug, name, size }] }`.

### Paths

A **Path** is a top-level folder of a site published on its own, such as one plan per ticket on a
team's site: `fling deploy ./plan --name payments-plans --path PAY-412`. Each Path has its own
versions, rollback, owners and publishers, and is served at `<site>/<folder>/`. Who can open it is
the site's. Its owners and publishers, and the site's owners, can publish it, roll it back and
change it; the site's publishers can make new Paths. On a Fling with Paths (the `paths`
capability):

```sh
fling paths payments-plans                        # its Paths: folder, title, version, state, can you publish, updated; how many are live
fling versions payments-plans --path PAY-412      # the Path's own versions (* = live)
fling files payments-plans --path PAY-412         # the files of its live version (or give a version id)
fling rollback payments-plans <versionId> --path PAY-412   # roll back only the Path
fling owners payments-plans --path PAY-412 --add cat@example.com
fling publishers payments-plans --path PAY-412 --add bob@example.com
fling paths archive payments-plans PAY-412        # take it off the site (404), keep its versions; `paths unarchive` brings it back
fling paths delete payments-plans PAY-412         # delete it and its versions (asks first unless --yes; says whether an admin can recover it)
fling pull payments-plans --path PAY-412          # its files, to change and deploy back to the Path
```

A site may have as many live Paths (published, not archived) as its Fling allows: `fling paths`
says how many it has of that limit (the instance's `limits.pathsPerSite`, 1000 unless it sets
fewer). Publishing to a new Path, or bringing back an archived one, past it is refused with
`too_large`: archive one with `fling paths archive`, or publish to an existing Path.

**The home page.** A site's home page (its root `index.html`) can list its Paths, three ways:

- **Default**: with no `index.html` of its own, the site's home page is a listing of its live
  Paths. A site whose first publish is a Path gets one. Nothing to do.
- **Custom**: your own `index.html` with a Paths block, which Fling fills with the live Paths
  whenever one changes (and serves as JSON at `/_fling-paths.json`). `fling paths init [dir]
  --template plans|docs|reports|minimal [--title T]` writes a starter (it never replaces an
  `index.html` without `--force`); adapt it, keeping the block, check it with `fling paths check
  [dir|file]` (errors exit 1, warnings are printed), then deploy the folder as the site root,
  without `--path`. The block is the bare marker `<!-- fling:paths -->` (Fling's default list,
  styled by your page) or a template, `<!-- fling:paths sort=updated --> <a href="{{href}}">{{title}}</a>
  <!-- fling:empty --> None yet. <!-- /fling:paths -->`, whose item repeats per Path with
  `{{href}} {{folder}} {{title}} {{updated}} {{date}} {{version}}`. Options: `sort=updated|oldest|folder|folder-desc`,
  `nocontrols`, `nostyle`; `<!-- fling:paths-controls -->` places the search and sort controls.
- **None**: an `index.html` without a Paths block lists no Paths, and a deploy says so.

With `--json`, `fling paths` prints `{ name, paths: [{ folder, title, url, currentVersionId,
archived, owners?, publishers?, canPublish, createdAt, updatedAt }] }`.

### Groups

A group is a named list of people, such as a team, that anyone signed in can use in a site's
audience. Everyone can list groups and see who is in one; only the group's owner, who made it, can
change its members, rename it or delete it:

```sh
fling groups                                          # every group (--mine: only yours)
fling groups --members bob@example.com,cat@example.com  # the groups of exactly these people
fling groups show design                              # its members
fling groups create design --name "Design team" --add bob@example.com,cat@example.com
fling groups add design dan@example.com
fling groups remove design bob@example.com
fling groups rename design "Designers"
fling groups delete design                            # asks first unless --yes
```

A slug is lowercase letters, digits and single hyphens, unique on the Fling; a group holds up to 500
people, and an audience names up to 10 groups. Taking someone out of a group shuts them out of the
sites it opens within 5 minutes. Deleting a group never opens a site up: sites whose audience
names it keep their restriction, and anyone it let in loses access. Where it was the only entry,
`fling access` shows "a deleted group (#<id>)" and only you can open the site until you add
people or groups (`--remove-group '#<id>'` takes the reference out).

## Comments

People review a site on its review page (`<your Fling>/review/<name>`, the **Review** button on the
sites page): the site beside its comments. Anyone signed in who can open the site can comment; the
CLI reads and writes the same threads. On a Fling with comments, `fling deploy` (and the MCP
server's `fling_deploy` / `fling_publish`) also prints the review page as the link to share for
feedback (`reviewUrl` in `--json`); reviewers sign in to use it.

| Command | |
|---|---|
| `fling comments <name> [--path <page>] [--all]` | open threads (with replies) by page; `--all` adds resolved ones |
| `fling comment <name> "text" [--path <page>]` | comment on a page (default `/`) |
| `fling comment <name> "text" --reply <id>` | reply to a thread |
| `fling comment <name> "text" --edit <id>` | replace the text of a comment you wrote (it is marked edited) |
| `fling react <name> <id> <emoji> [--remove]` | react to a comment with 👍 ❤️ 🎉 👀 ✅ 😄 (or `+1`, `heart`, `tada`, `eyes`, `check`, `smile`); `--remove` takes yours back |
| `fling resolve <name> <id> [--reopen]` | resolve a thread, or reopen it |
| `fling uncomment <name> <id> [--yes]` | delete a comment (a thread with its replies): your own, or any on your site |

To mention someone, write `@` and their email in the text (`"@ana@example.com can you check
this?"`, at most 10 a comment): they are emailed if they can see the site. A mention of someone who
can't stays plain text, and `fling comment` says so (`mentionsIgnored` in `--json`).

`fling comments` ends, while threads are open, with what to do to address them: pull the live
version, change what each thread asks for, deploy on the pulled base, reply to each thread saying
what changed, and resolve it. The review page's **Hand to your agent** button copies a prompt that
sends an AI assistant there.

## Suggested edits

On a Fling with suggested edits (the `suggestEdits` capability), people a site's owners choose can
suggest changes to its html pages' text, lists and tables on the review page. A suggestion reaches
the site only when an owner or publisher takes it in with a publish.

| Command | |
|---|---|
| `fling suggestions <name>` | who can suggest, and the suggestions waiting (id, page, author, before → after; `stale` ones changed since and are left out) |
| `fling suggestions <name> off\|people\|everyone [--email <emails...>] [--group <slugs...>]` | set who can suggest: nobody (the default), the owners and publishers plus the people and groups named, or everyone signed in who can open it. Paths follow the site's setting |
| `fling suggestions <name> --reject <id>` | reject one (one you made is dropped instead); the next version credits it as rejected |

To take them in: `fling pull <name> <dir>` splices the open suggestions into the files and lists
them; check each against your source and make the same change there; then `fling deploy <dir>` on
the version pulled says how many it took in. The review page's **Publish accepted** does the same
from the browser. A publish of html that nobody can suggest edits to ends with a hint saying
people could, with the site's URL.

## Forms

A form collects structured feedback on a site's review page: a label per page, rubric scores, an
A/B preference, a flagged passage's severity. It is a JSON Schema the review page renders, and
reviewers' answers (responses) come back as data you can export, instead of codes typed into
comments. On a Fling with forms (the `forms` capability, on with comments), put a
`fling.forms.json` at the top of the folder you deploy:

```sh
fling forms init ./dist --template labels --title Labels   # a starter: labels, rubric, compare, issue or survey
fling forms check ./dist                                   # as a deploy will: errors, and the pages each form applies to
fling deploy ./dist                                        # sends it as the site's forms (never served as a file)
fling responses my-app                                     # who answered which page, and how far each form has got
fling responses my-app --format csv -o labels.csv          # the export: json, jsonl or csv
```

- `fling deploy` checks the file against the folder's pages and stops on errors. After the deploy
  it lists each form and the pages it applies to (`forms` in `--json`). Without the file, it ends
  with one line on adding a form (`formsHint` in `--json`; `--quiet` leaves it out).
- Without the file, deploying a whole site removes its forms. A pulled folder keeps them, unless it
  was pulled with a `fling.forms.json` you have since deleted. Forms are the site's: a `--path`
  deploy leaves them as they are and refuses a folder with `fling.forms.json`. Deploy the forms with
  the site's root, with `paths` patterns that reach the Path's pages (`PAY-412/**`).
- `fling pull` writes the site's `fling.forms.json` back into the folder.
- On a form with `"visibility": "own"`, reviewers see only their own answers; the site's owners see
  everyone's.

| Command | |
|---|---|
| `fling forms <name> [--path <page>]` | the live forms: a line per form, then the config as JSON (`> fling.forms.json` saves it) |
| `fling forms init [dir] [--template <name>] [--title <title>] [--force]` | write a starter `fling.forms.json` |
| `fling forms check [path]` | check a folder's `fling.forms.json` (or a file) against the folder's pages |
| `fling responses <name> [--form <id>] [--path <page>] [--format json\|jsonl\|csv] [-o file]` | the responses as a table with progress, or the export |

## Webhooks

A webhook sends what happens on a site to a system of yours: a signed JSON message for each form
response, suggested edit, approval, publish and comment, on the site and every Path in it (each
message names its Path in `path`). On a Fling with webhooks (the `webhooks` capability), a site's
owners manage them:

```sh
fling webhooks my-app                                                  # id, URL, events, on or off, last delivery
fling webhooks add my-app --url https://hooks.example.com/fling        # every event
fling webhooks add my-app --url https://hooks.example.com/fling --events response.created,version.live
fling webhooks test my-app <id>                                        # a signed webhook.test, within a couple of minutes
fling webhooks deliveries my-app <id>                                  # recent attempts: time, event, status, duration
```

- `add` prints the page of the web app where you copy the signing secret (`secretUrl` in
  `--json`), never the secret: only an owner's browser session reveals it.
- Messages are signed to the [Standard Webhooks](https://www.standardwebhooks.com) spec
  (`webhook-id`, `webhook-timestamp`, `webhook-signature`); verify them with its libraries.
- After 20 deliveries in a row are given up, Fling turns a webhook off; `enable` turns it back on.

| Command | |
|---|---|
| `fling webhooks <name>` (`list`, `ls`) | the site's webhooks |
| `fling webhooks add <name> --url <url> [--events <a,b>]` | add one (every event unless `--events`; `*` or `all` for every one) |
| `fling webhooks enable <name> <id>` / `disable <name> <id>` | turn one on or off, keeping it and its secret |
| `fling webhooks remove <name> <id>` (`rm`) | remove one: Fling stops sending and its secret is gone |
| `fling webhooks test <name> <id>` | send it a `webhook.test` message |
| `fling webhooks deliveries <name> <id>` | its recent delivery attempts |

## Site servers

On a Fling that runs them (`servers` in its `/.well-known/fling`), a site can have a small server
of its own beside its static files: put a `server.ts` (or `server.js`) at the top of the folder,
and `/api/*` on the site goes to it, behind the site's access. `fling deploy` bundles it and its
npm dependencies into one module, `_fling/server.mjs`; the server's source, `fling.json`,
`package.json` and the lockfiles stay behind. Type it with `@nearform/fling/server`
(`npm install -D @nearform/fling`), which gives `viewer(request)`, `file(path)` and
`secret(name)`. The full guide, with five worked examples, is
[docs/site-servers.md](https://github.com/nearform/fling/blob/main/docs/site-servers.md).

| Command | |
|---|---|
| `fling dev [dir] [--as <email> [--guest]] [--port <n>] [--spa] [--reset-data]` | serve the folder as its site will be, at `http://localhost:47180` (only `localhost`, `127.0.0.1` or `[::1]` at that port is answered), with the server rebuilt on save and run under Node's permission model (it reads only the folder; no file writes, processes or workers); secrets from `.env`, `.env.local` overriding, only the names `fling.json` declares. Site data and files are kept in the folder's `.fling/` (never published); `--reset-data` empties them first |
| `fling secrets set <name> <SECRET>` | set a site secret from stdin (`< file`, or typed at a prompt), never from the command line; `--from .env A B` reads only the names you list. Prints what it did: the live server restarted, the waiting version live, or a start that failed with its log |
| `fling secrets ls <name>` / `fling secrets rm <name> <SECRET>` | names, who set each and when (never values), the declared ones not set, and the version waiting for secrets with what it still needs; `rm` tries a waiting version again, as `set` does |
| `fling logs <name> [--since 1h\|1d\|<ISO time>] [-f, --follow]` | the server's request lines and what it printed; `--follow` polls every 2 seconds |

### Site data

On a Fling with site data (`siteData` in its `/.well-known/fling`), a server keeps documents and
files with `db` and `files` from `@nearform/fling/server`. The site's owners (and admins, from the
browser to change anything) see and manage them with `fling data`; `fling info <name>` shows the
usage of both quotas, and `fling deploy` says how much data the server has and its indexes' states.

| Command | |
|---|---|
| `fling data <name>` | each collection's documents, size and indexes, the files, and the quota used |
| `fling data <name> ls <collection> [--where field=value]… [--limit n] [--cursor c] [--desc]` | documents by id, or by an index; a value is JSON when it parses (`n=3`, `done=true`), else text. `--cursor` pages on |
| `fling data <name> get\|rm <collection> <id>` | one document, or delete it |
| `fling data <name> put <collection> <id> [json]` | write a document, from the argument or stdin |
| `fling data <name> files [prefix] [--limit n] [--cursor c]` | the files, by key, a page at a time |
| `fling data <name> export [--out file.zip]` | every document (one JSON line each) and file, in a zip |
| `fling data <name> import <file.zip>` | write an export's documents and files into the site, keeping their ids |
| `fling data <name> clear --yes` | delete every document and file; the live version's indexes stay |

`fling dev` keeps a server's data in `.fling/data` and its files in `.fling/files`, builds
`fling.json`'s indexes at once, and serves upload and download links itself; realtime is off.
`fling data export --from-dev [dir]` and `fling data import <file> --to-dev [dir]` move data
between a site and a local folder (stop `fling dev` before an import). Every command takes `--json`.

A deploy whose secrets aren't all set uploads and waits: it names the secrets, and the version goes
live as soon as the last one is set. If its server then fails to start, it keeps waiting, and each
later `fling secrets set` or `rm` tries it again. A server on a public site asks first (`--yes` in scripts), on
`fling deploy` and on `fling access --public` or `fling visibility public`.

## Notifications

A Fling with email tells you when a site is shared with you (directly or through a group), when
you are added to a group, and when someone comments on your site or replies in your thread. You
choose what you hear about, per event and channel; the same settings are on the web app's
**Settings → Notifications** page, and every email has a link to stop that kind of email.

| Command | |
|---|---|
| `fling notifications` | a table of events × channels: on or off, `*` where you chose it rather than the default |
| `fling notifications set <event> <channel> on\|off\|default` | change one event on one channel (`default`: back to the Fling's default), e.g. `fling notifications set comment.created email off` |
| `fling notifications mute` / `unmute` | stop everything, or start again (your choices are kept) |
| `fling notifications sent` | what was sent to you in the last 30 days: when, the subject and its events |

On a Fling without notifications they say so. `--json` prints the settings as the API returns them
(`{ channels, events, muted, cells, overrides }`) or `{ sent: [...] }`.

Global options: `--json` prints machine-readable output, and `--server <url>` points one command at
another server (a remembered one brings its key; see [Several Flings](#several-flings)). Exit codes are `0` ok, `1` error, `2` not logged in and `3` forbidden.

Environment: `FLING_API_KEY`, `FLING_URL`, `FLING_CONFIG_DIR`, `FLING_DEBUG`, `FLING_DOWNLOADS_DIR`
(where the MCP server looks for files given by name first), `FLING_ADD_SERVER` (a Fling the MCP
server adds to the remembered ones when it starts), `FLING_NO_WAIT=1` (after a deploy or a new share
link, don't wait the few seconds it takes to reach every edge), `FLING_NO_UPDATE_CHECK` (never say
that a newer Fling release is out; see [Staying up to date](#staying-up-to-date)).

## Claude Code plugin and MCP

The Fling plugin gives Claude a `fling` skill plus an MCP server (`fling mcp`), so you can say
"fling the dist folder and give me a share link":

```sh
fling setup
```

Or install it by hand in Claude Code:

```
/plugin marketplace add nearform/fling
/plugin install fling@fling
```

Log in once with `fling login <url>` (or `npx @nearform/fling login <url>` if it is not installed).
The MCP server reuses your logins. It re-reads the config on every call, so a `fling login` or
`fling use` in a terminal takes effect without a restart.

**Several Flings.** The MCP server knows every Fling the CLI remembers, and every tool that talks to
a Fling takes an optional `server`: its address, host or a unique part of it (as `fling use`
accepts).

- With one Fling (or none), calls go to it and `server` can be left out. The tool descriptions
  name that Fling and where its sites live.
- With several, the server is chosen explicitly. The instructions and descriptions list the Flings
  by host and mark the current one. Claude settles which Fling the conversation uses at the start,
  from your words ("on the other one", "on fling.example.com") or by asking you, with your current
  Fling as the suggestion. It says which one it is using and passes it as `server` on every call,
  switching only when you ask. A call without `server` (reads included) does not run: it answers
  with the list of Flings so Claude can ask.
- `fling mcp --server <url>` (or `FLING_URL`) pins the server: calls without `server` go there.
- The CLI itself is unchanged: `fling use` and the current Fling govern CLI commands.

The MCP tools:

- `fling_deploy`: a folder, `.html`, `.zip` or other file on this computer, by path or just its
  name (looked up like the CLI does). `sitePath` (with `name`) publishes it as that Path of the
  site, the rest untouched, like `--path`. A folder pulled with `fling pull` or `fling_pull` deploys
  on the version pulled, like the CLI; `force: true` publishes over whatever is live.
- `fling_pull`: downloads a site into a folder on this computer (default
  `~/Documents/Claude/fling/<name>`) to change it and deploy it again with `fling_deploy`, with the
  site's open suggested edits spliced in for an owner or publisher (`suggestions: false` for the
  published files); `fling_deploy` of the folder takes them in.
- `fling_read_files`: a site's files inline, a page at a time, for reading without a download.
- `fling_publish`: files passed inline, for content Claude wrote in the conversation. It has the same
  definition as the remote connector's tool; `path` publishes them as that Path of the site;
  `base` (a version from `fling_read_files`) sends only the files that changed, `remove` names
  files to delete, and `suggestions` the suggested edits `fling_read_files` spliced in that it
  keeps.
- `fling_set_suggestions`, `fling_suggestions_list` and `fling_suggestion_reject`: who can suggest
  edits, what is waiting, and rejecting one, like `fling suggestions`.
- `fling_upload_begin` and `fling_upload_finish`: a sandbox upload, for files Claude made in its
  cloud code-execution sandbox. Begin returns a script Claude runs there, which zips the files and
  uploads them to a signed URL on the Fling's host; finish publishes them. Claude's sandbox must be
  allowed to reach that host (see
  [Claude's sandbox](../../platforms/aws/DEPLOY.md#claudes-sandbox-allow-your-flings-host)). Cowork's
  files need neither: `fling_deploy` maps its sandbox paths to the folders on this computer.
- `fling_find_files`: recent `.html`/`.zip` files and folders with an `index.html` in those folders,
  newest first (last 14 days by default).
- `fling_login`: opens the browser sign-in. If you haven't finished after about 30 seconds it returns
  and keeps waiting in the background for up to 5 minutes. With `server` it signs in to another
  Fling, including a new one, which becomes current only if none is.
- `fling_servers`: lists the Flings on this computer (address, name, who is signed in, which is
  current), read when called. `{use: <server>}` makes one current, the same as `fling use`.
- `fling_doctor`: the checks of `fling doctor`, read-only, as lines and data. Claude calls it when
  something about Fling doesn't work (sign-in, tools missing, versions) and tells you the fixes.
- `fling_paths` (a site's Paths, and what its home page does with them) where a Fling has Paths,
  and `fling_paths_template` and `fling_paths_check` (a starter home page with a Paths block, and
  its check), which need no Fling. `fling_info`, `fling_files` and `fling_rollback` take `path` to
  act on one Path.
- `fling_stats` (a site's views and pushes, or without a name your live sites', counts only) where a Fling has metrics.
- `fling_webhooks` (a site's webhooks, or with `id` that one's recent deliveries), `fling_webhook_add`,
  `fling_webhook_remove` and `fling_webhook_test` where a Fling has webhooks. `fling_webhook_add`
  returns the link where the user copies the signing secret; Claude never sees the secret.
- `fling_check_name`, `fling_list`, `fling_info`, `fling_files`, `fling_share`,
  `fling_set_visibility`, `fling_archive`, `fling_keep` (where a Fling has the archive policy), `fling_rollback`, `fling_delete` (needs
  `confirm: true`; its result says whether an admin can recover the site), `fling_admin_deleted`
  (admins: deleted sites and Paths, a page at a time, newest or oldest first, with the link to Admin → Deleted to restore one or delete it for good), `fling_admin_archive_policy` (admins, where a Fling has the archive policy: what it would or will do, with the link to Admin → Archive policy to switch it), `fling_whoami`, the comment tools when a Fling has comments, the forms tools when it has forms
  (`fling_forms`, `fling_forms_template`, `fling_forms_check`, `fling_responses_list`, and
  `fling_response_submit`, which answers a form as you, only when you ask), and
  `fling_set_audience` (`add`, `remove`, `set` or `clear` the people who can open a private site,
  and `addGroups`, `removeGroups`, `setGroups` for groups) when it can limit sites to listed
  people, `fling_set_owners` and `fling_set_publishers` (the same changes, to a site's owners or
  publishers) where it has site roles, and the group tools (`fling_groups`, `fling_group_show`, `fling_group_create`,
  `fling_group_members`, `fling_group_rename`, `fling_group_delete`) when it has groups, and
  `fling_notifications` and `fling_notifications_set` (`muted`, and `cells` of
  `{ event, channel, value: on|off|default }`) when it has notifications.

Results that give URLs (deploys, publishes, comments) end with the Fling they went to.

**Updates.** When a Fling the MCP server knows runs a newer release than it, its instructions say
so, and so does the first `fling_publish` or `fling_deploy` result of the session on that Fling.
Claude then suggests the update command (`npm i -g @nearform/fling@latest && fling setup`, then
restart Claude): inside Claude you never see the CLI's own update line.

The MCP server never prompts:

- **Names.** Without a `name`, `fling_deploy` uses the generated name and fails with suggestions if
  it is taken. `fling_check_name` (with a `name`, or a `path` to see its generated name) lets the
  agent confirm a name with you first.
- **No `index.html`.** If there are HTML pages but no home page (no `index.html`, nor a Markdown
  `index.md`, `README.md` or lone `.md` file on a Fling that renders Markdown), `fling_deploy` and
  `fling_publish` don't deploy. They ask the agent to check with you, then retry with
  `listHtml: true` (generate the listing) or `listHtml: false` (deploy anyway).

## Claude Desktop extension

For Claude Desktop (including Cowork), install the one-click extension. It runs the same MCP server
on your computer, so Claude can fling files you downloaded or that Claude Desktop saved, by name,
without uploading anything from Claude's sandbox.

1. Download `fling.mcpb` from any Fling (Get started → Download, or `https://<your Fling>/downloads/fling.mcpb`).
2. Double-click it, or drag it into Claude Desktop, or go to **Settings → Extensions → Advanced
   settings → Install Extension…** and pick the file.
3. Optional setting: **Downloads folder** (default `~/Downloads`).
4. Ask Claude to "fling Pitch Deck.html from my Downloads". If you're not signed in, Claude calls
   `fling_login` and your browser opens. The extension and the CLI share the logins in
   `~/.fling/config.json`.

There is one extension for every Fling. When it starts, it adds the Fling you downloaded it from to
the ones this computer knows (if it isn't there yet) without changing the current one, unless none
is current. Installing a copy from another Fling updates the same extension in place. To use
another Fling, ask Claude to sign in to it (`fling_login` with its address) or run
`fling login <url>`. With several Flings, Claude agrees with you which one to use, as described in
[Several Flings](#claude-code-plugin-and-mcp) above.

It needs Node.js 20 or later, which Claude Desktop provides, on macOS or Windows.

Build it with `pnpm --filter ./apps/cli build:mcpb`. That bundles `src/mcp-entry.ts` and every
dependency into one file, then validates and packs `mcpb/manifest.json` into `dist/fling.mcpb`
(with `FLING_MCPB_SERVER_URL` set, its origin is baked into the extension's env as
`FLING_ADD_SERVER`, the Fling added on start). A deploy publishes it at `/downloads/fling.mcpb`.

To use the MCP server in another client, run it over stdio:

```json
{ "command": "npx", "args": ["-y", "@nearform/fling@latest", "mcp"] }
```

## Development

From the repo root:

```sh
pnpm cli login http://localhost:47101   # against `pnpm dev`
pnpm --filter ./apps/cli test
pnpm --filter ./apps/cli build         # → dist/cli.js
```
