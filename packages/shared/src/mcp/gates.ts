/**
 * The capability checks of the MCP tools, in one place: each gate reads one flag of the Fling's
 * `/.well-known/fling` and says, in words, what the Fling lacks. The remote server asks a tool's
 * gate when it registers the tool; the local one, which talks to several Flings, offers the tool
 * when some known Fling passes and asks again on every call, for the Fling the call goes to
 * (`requireGate`). A check that depends on the input (a `path`, `access`) is a gate a handler
 * requires itself.
 */
import { archivePolicyOf, archivePolicyOnOf } from '../archive-policy.ts'
import type { InstanceMetadata } from '../instance.ts'
import { ToolError } from './errors.ts'

/** What a gate reads of the metadata. */
type Capabilities = Pick<InstanceMetadata, 'capabilities'>

export interface Gate {
  /** The flag it reads: what the local server reads its metadata again for when it predates it. */
  capability: string
  /** Whether a Fling with this metadata passes. */
  on(instance: Capabilities): boolean
  /** What the Fling lacks, after its name: "has no Paths". */
  off: string
  /** Refuse when the metadata can't be had (an older server would do the wrong thing). */
  refuseUnknown?: boolean
}

/** A flag; `missing` is what a metadata copy from before the flag means. */
const flag =
  (name: string, missing = false) =>
  (instance: Capabilities) =>
    instance.capabilities[name] ?? missing

export const GATES = {
  accessLevels: {
    capability: 'accessLevels',
    on: flag('accessLevels'),
    off: 'has no access levels yet: leave out `access`, then use fling_set_visibility or fling_set_audience',
  },
  siteRoles: {
    capability: 'siteRoles',
    on: flag('siteRoles'),
    off: 'has no site owners and publishers yet',
  },
  // An older server ignores `base` and `path`, and would replace the whole site.
  pull: {
    capability: 'pull',
    on: flag('pull'),
    off: "can't pull sites or publish on a pulled version yet",
    refuseUnknown: true,
  },
  pathPublish: {
    capability: 'pathPublish',
    on: flag('pathPublish'),
    off: "can't publish to a path yet: publish the whole site instead",
    refuseUnknown: true,
  },
  sandboxUpload: {
    capability: 'sandboxUpload',
    on: flag('sandboxUpload'),
    off: 'has no sandbox uploads yet (it runs an older Fling): publish with fling_publish instead',
    refuseUnknown: true,
  },
  paths: { capability: 'paths', on: flag('paths'), off: 'has no Paths' },
  audiences: {
    capability: 'audiences',
    on: flag('audiences', true),
    off: "can't limit a site to listed people",
  },
  sharedSites: {
    capability: 'audiences',
    on: flag('audiences', true),
    off: "can't limit a site to listed people, so nothing is shared",
  },
  groups: { capability: 'groups', on: flag('groups', true), off: 'has no groups' },
  comments: { capability: 'comments', on: flag('comments', true), off: 'has comments turned off' },
  forms: { capability: 'forms', on: flag('forms'), off: 'has no forms' },
  suggestEdits: {
    capability: 'suggestEdits',
    on: flag('suggestEdits'),
    off: 'has no suggested edits',
  },
  notifications: {
    capability: 'notifications',
    on: flag('notifications', true),
    off: 'has no notifications',
  },
  metrics: { capability: 'metrics', on: flag('metrics'), off: 'has no site metrics' },
  servers: { capability: 'servers', on: flag('servers'), off: "doesn't run site servers" },
  webhooks: { capability: 'webhooks', on: flag('webhooks'), off: 'has no webhooks' },
  siteData: {
    capability: 'siteData',
    on: flag('siteData'),
    off: 'has no site data: its site servers keep nothing',
  },
  archivePolicy: {
    capability: 'archivePolicy',
    on: archivePolicyOf,
    off: 'has no archive policy: it never archives sites for disuse, so there is nothing to keep them from',
  },
  /** The policy in any form: archiving, or purging deleted sites only. */
  archivePolicyOn: {
    capability: 'purgeDeleted',
    on: archivePolicyOnOf,
    off: 'has no archive policy',
  },
} as const satisfies Record<string, Gate>

/** Whether a Fling with this metadata passes (none: no). */
export const gateOn = (gate: Gate, instance: Capabilities | null | undefined): boolean =>
  instance ? gate.on(instance) : false

/**
 * Why a call to the Fling is refused, or undefined when it passes. Without its metadata it passes
 * (the server decides) unless the gate refuses the unknown. `where` follows its name.
 */
export function gateRefusal(
  gate: Gate,
  instance: Pick<InstanceMetadata, 'name' | 'capabilities'> | null | undefined,
  where = ''
): string | undefined {
  const refused = instance ? !gate.on(instance) : gate.refuseUnknown === true
  return refused ? `${instance?.name ?? 'This Fling'}${where} ${gate.off}` : undefined
}

/** Refuse a call the Fling can't take; returns its metadata (read again if it predates the flag). */
export async function requireGate(
  gate: Gate,
  ctx: {
    where: string
    instanceWith(capability: string): Promise<InstanceMetadata | null>
  }
): Promise<InstanceMetadata | null> {
  const instance = await ctx.instanceWith(gate.capability)
  const refusal = gateRefusal(gate, instance, ctx.where)
  if (refusal) throw new ToolError(refusal)
  return instance
}
