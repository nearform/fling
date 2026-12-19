---
title: Comments and the review page
part: feedback
order: 10
summary: Reviewers comment on a site's pages beside the site itself; you act on them and resolve them.
requires: [comments]
sources: [apps/api/src/comments.ts, packages/shared/src/comments.ts, apps/api/src/policy.ts, apps/web/src/pages/Review.tsx, apps/web/src/components/review/**, apps/web/src/lib/review*.ts, apps/web/src/components/SiteButtons.tsx, apps/cli/src/commands/comments.ts, packages/shared/src/mcp-tools.ts, packages/shared/src/mcp/**]
verified: a9fee33
---

Every site has a review page, `{{instance:origin}}/review/<name>`, that shows the site with its
comments beside it. Reviewers leave comments on any page, pinned to a spot or a passage if they
like. You, or your assistant, read them, fix the site, and resolve the threads.

When you publish, the result gives the review link first: it is the link to send when you want
feedback. Reviewers sign in to use it.
<!-- requires: suggestEdits -->
Where a site's owners let them, reviewers can also [suggest edits](/guide/feedback/suggested-edits)
to its pages in place, on the same review page.
<!-- /requires -->

## Who can comment

Anyone signed in who can open the site can read, write, react to and resolve its comments. On a site limited
to specific people and teams, that means only them, its owners and its publishers. On a public
site, the review page still needs sign-in. Someone with only a [share link](/guide/share/share-links)
can open the site but not comment.

Everyone can edit and delete their own comments, and move their own pins. A site's owners can
delete anyone's, but nobody can edit someone else's or move their pin.
<!-- requires: forms -->
A response to a form can't be edited; a form answered once per page is answered again instead.
<!-- /requires -->

## Mentioning someone

Type **@** in a comment, a reply or an edit, and pick someone from the list: the site's owners and
publishers, the people and teams it is shared with, and whoever has commented on it, as long as
they can open the site now. The list shows each person's name with their address under it; the
box shows the one you pick by name, and they get an email. If two people in one comment would
show the same name, the second keeps their address so you can tell them apart. To mention someone
not in the list, type @ and their full address.

Only people who can open the site can be mentioned. A mention of anyone else stays plain text and
tells them nothing; the box says so before you post (**can't see this site**), and so does the
result afterwards. Editing a comment emails only the people it newly mentions. A comment mentions
up to {{fact:mentions-max}} people.

Mentions show as chips with the person's name (their address is the tooltip), and the ones of you
stand out. A mention of someone who can't open the site stays plain text, so you can tell it
reached nobody. The comment itself holds the address, so `fling comment`, your assistant and the
emails show `@` and the address. The filter icon can show only the threads that
mention you.

## Reacting

React to a comment or a reply with one of {{fact:reactions}}: a quick "agreed", "thanks" or
"looking at it" without a reply. Each reaction shows under the comment with how many people chose
it. You add each one once, and can take it back. A reaction emails nobody. A comment holds up to
{{fact:reactions-max}} reactions.

## In your assistant

- "What feedback is there on `q3-report`?"
- "Fix what the comments on `q3-report` ask for, republish, and resolve those threads." (the
  review page's **Hand to your agent** button copies a prompt like this)
- "Reply to the thread about the chart on `q3-report`: the numbers are from March."

- "Fix the typo in my comment on `q3-report`."
- "Ask ana@example.com on `q3-report` whether the chart is right." (the assistant writes
  `@ana@example.com` in the comment)
- "Put 👀 on the open threads on `q3-report` you're working on."

The assistant reads comments, with their reactions, and resolves the threads it has dealt with. It
only posts, edits, reacts to or deletes a comment when you ask, because comments are signed with
your name.

## On the command line

```sh
fling comments q3-report                     # open threads, by page
fling comments q3-report --all               # with resolved ones too
fling comments q3-report --path /docs/       # only one page
fling comment q3-report "Typo in the title" --path /docs/
fling comment q3-report "Fixed now" --reply <id>
fling comment q3-report "@ana@example.com is this right?"   # mention someone
fling comment q3-report "Typo in the subtitle" --edit <id>   # change your own comment
fling react q3-report <id> eyes             # react with 👀 (the emoji or its name; --remove takes it back)
fling resolve q3-report <id>                 # --reopen to open it again
fling uncomment q3-report <id>               # delete a comment (asks first unless --yes)
```

Deleting a thread deletes its replies too, and a comment's reactions go with it. `fling comments`
shows each comment's reactions under it. The names are `+1`, `heart`, `tada`, `eyes`, `check` and
`smile`.

## In the web app

Press **Review** on a site's card or its page. The review page shows the site in a frame, with the
review panel beside it. The **Review** button in the header, with its count of open comments<!-- requires: suggestEdits --> and suggestions
waiting<!-- /requires -->, shows
or hides the panel; on a narrow screen it slides up over the site, and you drag the bar at its top
to make it taller or shorter. Beside the site, drag its edge to make it wider; your browser
remembers the width. The panel's tabs are **Comments**<!-- requires: suggestEdits -->,
**Suggestions** (for people who can suggest edits, and for the site's owners and publishers while
there are suggestions)<!-- /requires -->
and, where the site has forms for its pages, [the form's own tab](/guide/feedback/forms).

<!-- requires: suggestEdits -->
Where the instance has [suggested edits](/guide/feedback/suggested-edits), the header has a
**Comment | Suggest** switch. Comment is for pins and threads; Suggest, where the site's owners let
you, changes the page's text in place. **Show**, beside it, turns the suggestions on the page on
and off, in either mode. To pin a comment, click **Comment** again while you're in Comment (or press C).
<!-- /requires -->

- Press **Comment** (or the C key), then click a spot, drag a box, or select some text in the page.
  Each pinned comment gets a numbered pin. Without comment mode, hold Alt (⌥) and click or drag, or
  just select text. Selected text goes into the new comment, ready to type; Ctrl+C (⌘C) still
  copies it, and Esc unselects it and cancels the comment while you haven't typed anything.
- The frame stays on the site. A link to another site shows a message with **Open in new tab**
  instead. A page that redirects to another site stays as it is, with a message saying where it
  goes; a page whose script sends it away as it opens is left blank, with a message.
- Before you post, drag the box to move it, or drag one of its corners to resize it; drag a spot's
  pin to move it. With the box or pin focused (Tab to it), the arrow keys move it (Shift: one pixel
  at a time) and Alt (⌥) with the arrow keys resizes it. Your own posted comments work the same
  way: select the thread and its box or pin shows the handles; the new place is saved when you let
  go. A comment pinned to selected text stays on its text, and nobody can move someone else's pin.
  Moving a pin doesn't mark the comment **edited**.
- For a comment about the whole page, type in **Add a comment…** and choose **Note**. Post it with
  the round send button beside it, or Enter; Shift+Enter starts a new line, and ✕ or Esc cancels.
  Page notes are listed at the top of their page, with a page icon instead of a number.
- The filter icon at the end of the panel's tabs chooses which comments you see: **This page** or
  **All pages** (grouped under each page's address); open, resolved or all threads; only yours
  (threads you started or replied in) or only those that mention you. It also sorts them by where
  they are on the page, newest first, or unread first. The icon takes the accent colour while it
  shows other than this page's open threads. **Show** in the header (the eye) turns the pins off and on.
- Each thread starts with its pin's number, then who wrote it and how long ago (point at the time
  for the date). Click a thread to open it: its replies and a
  **Reply…** box appear. The check at its top right resolves it, or reopens it once resolved. The
  **⋯** menu copies a link to the thread, or deletes it. The check and **⋯** show when you point
  at the thread, open it or move to it with the keyboard.
- To change what you wrote, choose **Edit** in its **⋯** menu, change the text, and press
  the check button (or Enter); ✕ or Esc leaves it as it was. An edited comment says **edited**; point
  at it for when.
- The smiley offers the reactions: beside the check and **⋯** on a comment with none, after its
  reactions on one with some. Click a reaction under a comment to add yours, or click it again to
  take it back; point at it to see who reacted.
- Pointing at a thread raises its pin in the page, and pointing at a pin marks its thread. When
  pins are scrolled out of view, a count at the top or bottom of the page takes you to the nearest.
- A dot marks what others wrote since you last had the review page open in this browser.
- **Hand to your agent**, the sparkles button beside the filter, copies a prompt for your AI assistant. Paste it where Fling is connected:
  the assistant reads the open comments, fixes the site, replies to each thread and resolves it.
- Press **?** (or the help button in the header) for every keyboard shortcut: J and K move between
  threads, R replies, E resolves, C starts a comment, Shift+C shows or hides the pins and Esc
  leaves comment mode<!-- requires: suggestEdits -->; S switches to Suggest<!-- /requires -->. They work whenever you aren't typing. In a comment or a reply, Enter posts
  it and Shift+Enter starts a new line.

<!-- requires: live -->
The avatars in the header show who else is reviewing now, and their pointers show where. New
comments appear without reloading.
<!-- /requires -->

## When it goes wrong

- **"Review mode is off"**: {{instance:name}} has comments turned off.
- **"No site named …"**: it may have been deleted or renamed, or you can't open it. Ask its
  owner to let you in.
- **"the most a site can have"**: a site holds up to {{fact:comments-max}} comments. Delete some
  resolved ones first.
- **"the most a comment can have"**: a comment holds up to {{fact:reactions-max}} reactions.
- **"is not a reaction"**: only {{fact:reactions}} (or their names) can be used.
- **"Not mentioned … can't see this site"**: that person can't open the site, so they weren't
  told. Share the site with them first, then mention them again in a new comment or an edit.

## Good to know

- Each comment remembers the version of the site it was written on, so feedback stays readable
  after you publish again.
- A comment holds up to {{fact:comment-max-chars}} characters.
<!-- requires: notifications -->
- A site's owners hear about new threads, everyone in a thread hears about replies, and the people
  a comment mentions hear about it. See [Notifications](/guide/feedback/notifications).
<!-- /requires -->
<!-- requires: servers -->
- On a site with a [site server](/guide/servers/visitors-and-limits#reviews), the review page says
  so above the site: what reviewers see may differ from one to the next, and what they do on it is
  real.
<!-- /requires -->
- For labels, ratings or scores, use a [form](/guide/feedback/forms) rather than comments.
