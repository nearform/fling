---
title: Suggested edits
part: feedback
order: 15
summary: Let reviewers change a page's text, lists and tables in place; you choose what to take in.
requires: [suggestEdits]
sources: [apps/api/src/suggestion-service.ts, apps/api/src/suggestions.ts, apps/api/src/pull.ts, apps/api/src/policy.ts, packages/shared/src/suggest*.ts, packages/doc/src/html/**, apps/web/src/pages/Review.tsx, apps/web/src/components/review/**, apps/web/src/components/site/SiteSuggest.tsx, apps/web/src/components/site/VersionCredit.tsx, apps/web/src/lib/suggest*.ts, apps/web/src/review-shell-main.ts, apps/cli/src/commands/suggestions*, apps/cli/src/commands/pull.ts, packages/shared/src/mcp-tools.ts, packages/shared/src/mcp/**]
verified: a9fee33
---

On an HTML site, the people you choose can change a page's text, lists and tables right on the
[review page](/guide/feedback/comments), instead of describing the change in a comment. Each change
is a suggestion: nothing reaches the site until one of its owners or publishers takes it in with a
publish. Taking suggestions in changes only the elements they touch; every other byte of the page
stays as you wrote it.

## Who can suggest

Each site has a second question in its **Access** section, under who can open it: **Who can suggest
edits**.

| Choice | Who can suggest |
|---|---|
| **Nobody** | Nobody, its owners and publishers included. Every site starts here. |
| **Specific people and teams** | The people and groups you name, and the site's owners and publishers. |
| **Everyone who can open it** | Everyone signed in who can open the site. |

Suggesting needs sign-in as a member: a guest, someone with only a
[share link](/guide/share/share-links) and someone signed out never suggest. On a public site,
**Everyone who can open it** means everyone signed in. The people you name must be members of {{instance:name}}.

Only the site's owners and publishers take suggestions in or reject them, whatever the setting, so
what was suggested before you chose **Nobody** can still be dealt with. A
[Path](/guide/team-sites/paths) follows its site's setting, and the suggestions on its pages go to
the Path's owners (the site's owners among them) and its publishers.

## In your assistant

- "Let ana@example.com and the design group suggest edits to `q3-report`."
- "Let everyone who can open `q3-report` suggest edits."
- "What edits have people suggested on `q3-report`?"
- "Take in the suggestions on `q3-report`, but not the one to the title."

The assistant changes who can suggest only when you ask. To take suggestions in, it pulls the site
with the open suggestions spliced into its files, checks each against the site's source and makes
the same change there, then publishes on the version it pulled, which takes them in. It rejects the
ones you, or its check, disagree with. When you publish an HTML site nobody can suggest edits to,
the result says how to let people, if you are someone who can change that.

## On the command line

See who can suggest and what is waiting, then set who can:

```sh
fling suggestions q3-report                                     # who can suggest, and the suggestions waiting
fling suggestions q3-report people --email ana@example.com --group design
fling suggestions q3-report everyone                            # everyone signed in who can open it
fling suggestions q3-report off                                 # nobody
fling suggestions payments-plans --path PAY-412                 # one Path's suggestions
```

`--email` and `--group` replace the whole list. Each suggestion is listed with its id, its page, who
made it and its text before and after.

Take them in by pulling the site and deploying the folder:

```sh
fling pull q3-report            # the files with the open suggestions spliced in, each one listed
# check them against your source; change what you need
fling deploy ./q3-report        # publishes on the version pulled and takes them in
```

`fling suggestions q3-report --reject <id>` rejects one (undo its change in the folder first); one
you made yourself is dropped instead. `fling pull q3-report --no-suggestions` writes the files as
they were published.

## In the web app

**Choose who can suggest.** Open the site from **Sites**, go to its **Access** section and choose
under **Who can suggest edits**. With **Specific people and teams**, add addresses and pick groups
in the list under it. Each choice saves at once.

**Suggest.** On the review page, switch **Comment | Suggest** in the header to **Suggest** (or
press S). Point at a block that takes suggestions and it is outlined: click it and type. A small
toolbar over the block has bold, italic, links, bulleted and numbered lists, rows and columns in a
table, undo, revert (back as published, dropping your suggestion) and **Done**. Enter finishes the block (in
a list, it adds an item), Shift+Enter starts a new line, and Tab moves to the next cell (in the last
cell, it adds a row). Your change is sent as a suggestion when you pause, use the toolbar or leave
the block.

Where you can't suggest, **Suggest** shows a lock, and pointing at it says why. **Comment** (or C)
takes you back to Comment.

**Which blocks take suggestions.** Paragraphs, headings, list items, table cells and simple lists.
A whole table becomes the suggestion once you add or remove a row or column; a table with merged
cells takes new and deleted rows only. Code, scripts and styles, images and other media, form
fields and buttons, drawings (SVG), formulas (MathML) and embedded pages are left alone, and so is
everything inside them. Nor does anything the page's script draws or changes after it loads take a
suggestion: a suggestion changes the page's file, and that isn't in it. In Suggest, a text block that can't
take a suggestion has a grey dashed outline, and pointing at one says why. The **Suggestions** tab
ends with how many of the page's blocks can.

**See suggestions.** The panel's **Suggestions** tab lists them, oldest first, each with who made
it, its page and what it changes, word by word. A table's says which rows, columns and cells
changed ("1 row added: …", "February → March"). **Suggestions** under **Show** in the header lays
them over the page, in either mode. The tab's filter icon chooses all pages (the default) or this page,
waiting, stale or both, and only yours. The count on the tab, and in the header's **Review** button,
is the suggestions waiting. Only people who can suggest, and the owners and publishers, see the
suggestions; an owner or publisher who can't suggest sees the tab and the **Suggestions** switch
while there are some.

**Take them in.** Each suggestion has **Accept** ticked; untick the ones to leave for now, or
**Reject** one. On your own suggestions, **Drop** takes them back. **Publish accepted** publishes a new version with the ticked ones taken in.
If an agent builds the site from its source, press **Copy for your agent** instead: it copies
instructions for the agent to pull the suggestions, make the same changes in the source and
publish, so its next publish doesn't undo them.

**Credit.** A site's **Versions** history says what each version took in, such as "took in 4
suggestions by Ana and Ben, 1 rejected". Click that line to see each suggestion, who made it and
who accepted or rejected it. The credit stays with its version.

<!-- requires: live -->
## Suggesting with others

When several people suggest on the same page, each sees the others as they work: an outline in
their colour round the block they are in, with their name, and their caret or selection. Their
suggestions appear as they land.

Click a block someone else is in and you are asked first: **Cancel**, or **Suggest anyway**.
<!-- /requires -->

When two people change the same block, the latest suggestion wins. The other person then sees, at
the top of their **Suggestions** tab, that yours replaced theirs, with **Copy my text** to keep what
they typed and **Dismiss**.

## When it goes wrong

- **Suggest has a lock**: nobody can suggest to the site yet, or you aren't one of the people its
  owners chose. Point at it to see which, and ask an owner to choose you in **Access**.
- **"Nothing on this page takes suggestions"**: the page's script builds what it shows, or it has no
  text, lists or tables. Change it in its source, with your agent.
- **"That block changed since this page loaded"**: someone published since you opened the page.
  Reload it and suggest again.
- **A suggestion marked Stale**: its block changed in a later publish, or it names a block that
  can't take suggestions, so it won't be taken in. Its author can redo it or drop it.
- **"Someone published the site since these suggestions were checked"**: **Publish accepted** found
  a newer version. The list has been checked again: look it over and publish.
- **"None of those suggestions fits the page as it is now"**: every one you chose is stale.
- **"suggestions waiting, the most it can have"**: a site, or a Path, holds up to
  {{fact:suggestions-max}} suggestions at once, counting those rejected since its last version.
  Publish a version that takes some in.
- **"as much in suggestions waiting as it can hold"**: a site's, or a Path's, suggestions hold up
  to {{fact:suggestions-size-max}} in all. Publish a version that takes some in.
- **"the most one person can have"**: one person keeps up to {{fact:suggestions-per-person-max}}
  suggestions waiting on a site, or a Path. Drop some of yours, or ask an owner to take them in or
  reject them. Changing one of yours again still works.
- **A deploy says some suggestions were skipped**: they were rejected or dropped after you pulled,
  or their block changed. Your files still hold their changes, so the new version has them; only
  the credit leaves them out.

## Good to know

- A suggestion changes one block, and its new contents hold up to {{fact:suggestion-max}}.
- The latest suggestion to a block wins. Changing your own again replaces it.
- An admin can change who suggests on any site from the web app, as its owners can. They suggest
  only where the setting lets them, and never take suggestions in on someone else's site.
- Deleting a site, or a Path, for good deletes its suggestions too.
