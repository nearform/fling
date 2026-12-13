/**
 * Comments on a site: comments (list), comment (add, reply or edit your own; `@<email>` in the text
 * mentions someone), react (or take a reaction back), resolve (or reopen), uncomment.
 */
import {
  ADDRESS_COMMENTS,
  authorLabel,
  type Comment,
  commentThreads,
  mentionsIgnoredNote,
  REACTION_NAMES,
  REACTIONS,
  reactionOf,
  reactionsLine,
  reviewUrl,
} from '@fling/shared'
import chalk from 'chalk'
import { type CommandContext, requireClient } from '../context.ts'
import { CliError } from '../errors.ts'
import {
  addComment,
  commentsEnabled,
  deleteComment,
  editComment,
  listComments,
  reactToComment,
  resolveComment,
} from '../sites.ts'
import { formatDate } from '../utils/output.ts'

/** The client, unless the stored instance says it has comments turned off. */
function commentsClient(ctx: CommandContext) {
  const instance = ctx.config.instance
  if (instance && !commentsEnabled(instance)) {
    throw new CliError(`${instance.name} has comments turned off`)
  }
  return requireClient(ctx)
}

const reviewPage = (ctx: CommandContext, name: string, path?: string) =>
  reviewUrl(ctx.config.instance?.appOrigin ?? ctx.config.serverUrl ?? '', name, path)

function describe(c: Comment, currentVersionId: string | null): string {
  const version =
    c.versionId === null
      ? ''
      : c.versionId === currentVersionId
        ? ''
        : chalk.dim(` (on version ${c.versionId})`)
  return `${chalk.bold(authorLabel(c.author))} ${chalk.dim(formatDate(c.createdAt))}${version}`
}

export async function runComments(
  ctx: CommandContext,
  name: string,
  opts: { path?: string; all?: boolean }
): Promise<void> {
  const list = await listComments(commentsClient(ctx), name, { path: opts.path })
  const all = commentThreads(list.comments)
  const threads = opts.all ? all : all.filter(t => t.comment.resolvedAt === null)
  const hidden = all.length - threads.length
  ctx.out.data({ ...list, reviewUrl: reviewPage(ctx, name) }, () => {
    const lines: string[] = []
    let lastPath: string | null = null
    for (const { comment: c, replies } of threads.sort((a, b) =>
      a.comment.path.localeCompare(b.comment.path)
    )) {
      if (c.path !== lastPath) {
        lines.push('', chalk.bold.underline(c.path))
        lastPath = c.path
      }
      const state = c.resolvedAt ? chalk.green(' ✓ resolved') : ''
      lines.push(`${chalk.dim(c.id)}${state}  ${describe(c, list.site.currentVersionId)}`)
      if (c.anchor?.quote) lines.push(chalk.dim(`  > ${c.anchor.quote}`))
      lines.push(...c.body.split('\n').map(l => `  ${l}`))
      if (reactionsLine(c)) lines.push(`  ${reactionsLine(c)}`)
      for (const r of replies) {
        lines.push(`  ${chalk.dim('↳')} ${describe(r, list.site.currentVersionId)}`)
        lines.push(...r.body.split('\n').map(l => `    ${l}`))
        if (reactionsLine(r)) lines.push(`    ${reactionsLine(r)}`)
      }
    }
    const summary = chalk.dim(
      `${threads.length} ${opts.all ? '' : 'open '}thread${threads.length === 1 ? '' : 's'}` +
        (hidden ? ` (${hidden} resolved — \`--all\` shows them)` : '') +
        ` · review: ${reviewPage(ctx, name)}`
    )
    const open = threads.some(t => t.comment.resolvedAt === null)
    const guidance = open ? ['', chalk.dim(ADDRESS_COMMENTS)] : []
    return [...lines, '', summary, ...guidance].join('\n').replace(/^\n/, '')
  })
}

/** Mentions of people who can't see the site stay plain text: say so. */
function warnIgnored(ctx: CommandContext, comment: Comment) {
  const note = mentionsIgnoredNote(comment).trim()
  if (note) ctx.log.warn(note)
}

export async function runComment(
  ctx: CommandContext,
  name: string,
  text: string,
  opts: { path?: string; reply?: string; edit?: string }
): Promise<void> {
  if (!text.trim()) throw new CliError('The comment is empty')
  if (opts.edit !== undefined) {
    if (opts.path !== undefined || opts.reply !== undefined) {
      throw new CliError('--edit changes only the text: it takes no --path or --reply')
    }
    const edited = await editComment(commentsClient(ctx), name, opts.edit, text)
    ctx.log.success(`Comment ${edited.id} on ${name} edited`)
    warnIgnored(ctx, edited)
    ctx.out.data(edited, () => reviewPage(ctx, name, edited.path))
    return
  }
  const comment = await addComment(commentsClient(ctx), name, {
    body: text,
    path: opts.path,
    parentId: opts.reply,
  })
  ctx.log.success(
    comment.parentId
      ? `Replied to ${comment.parentId} on ${name}`
      : `Comment added on ${name} ${comment.path}`
  )
  warnIgnored(ctx, comment)
  ctx.out.data(comment, () => reviewPage(ctx, name, comment.path))
}

export async function runReact(
  ctx: CommandContext,
  name: string,
  id: string,
  emoji: string,
  opts: { remove?: boolean }
): Promise<void> {
  const reaction = reactionOf(emoji)
  if (!reaction) {
    throw new CliError(`"${emoji}" is not a reaction`, {
      hint: `Use one of ${REACTIONS.map(r => `${r} (${REACTION_NAMES[r]})`).join(', ')}.`,
    })
  }
  const comment = await reactToComment(commentsClient(ctx), name, id, reaction, !opts.remove)
  ctx.log.success(
    opts.remove ? `Took back ${reaction} from ${id}` : `Reacted ${reaction} to ${id} on ${name}`
  )
  ctx.out.data(comment, () => reactionsLine(comment) || 'No reactions')
}

export async function runResolve(
  ctx: CommandContext,
  name: string,
  id: string,
  opts: { reopen?: boolean }
): Promise<void> {
  const comment = await resolveComment(commentsClient(ctx), name, id, !opts.reopen)
  ctx.log.success(opts.reopen ? `Thread ${id} reopened` : `Thread ${id} resolved`)
  if (ctx.json) ctx.out.data(comment, () => '')
}

export async function runUncomment(
  ctx: CommandContext,
  name: string,
  id: string,
  opts: { yes?: boolean }
): Promise<void> {
  if (!opts.yes) {
    if (!ctx.interactive) {
      throw new CliError(`Refusing to delete comment ${id} without confirmation`, {
        hint: 'Pass --yes to delete.',
      })
    }
    const ok = await ctx.confirm(`Delete comment ${id} (and its replies)? This cannot be undone.`)
    if (!ok) throw new CliError('Cancelled')
  }
  const result = await deleteComment(commentsClient(ctx), name, id)
  ctx.log.success(`Comment ${id} deleted`)
  if (ctx.json) ctx.out.data(result, () => '')
}
