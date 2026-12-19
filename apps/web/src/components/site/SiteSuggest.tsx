/**
 * Who can suggest edits (`suggestEdits` capability): the second question of the Access tab, under
 * who can open the site, as option cards: Nobody (the default), Specific people and teams (with
 * the people picker inline) or Everyone who can open it (@fling/shared's suggest.ts). Each choice
 * saves as it is made; so does every change to the list, as the rest of the page does. Choosing
 * Specific people and teams with nobody named leaves it to the owners and publishers. Paths have
 * no setting of their own: theirs is the site's.
 */
import {
  describeSuggest,
  type SiteWithAudience,
  SUGGEST_EMAILS_MAX,
  SUGGEST_GROUPS_MAX,
  SUGGEST_LABELS,
  type SuggestLevel,
  type SuggestSetting,
} from '@fling/shared'
import { InformationCircleIcon } from '@heroicons/react/24/outline'
import { useId, useState } from 'react'
import { useInstance } from '../../hooks/instance'
import { useSiteActions } from '../../hooks/queries'
import { peopleErrorMessage } from '../../lib/audience'
import { PeoplePicker } from '../PeoplePicker'
import { SiteSection } from './SiteSection'

const OFF: SuggestSetting = { level: 'off', emails: [], groups: [] }

const DESCRIPTIONS: Record<SuggestLevel, string> = {
  off: 'Reviewers can comment, but not suggest.',
  people: 'The people and teams you add, and the owners and publishers.',
  everyone: 'Everyone signed in who can open the site. Guests never suggest.',
}

export function SiteSuggest({ site }: { site: SiteWithAudience }) {
  const instance = useInstance()
  const groupsOn = instance?.capabilities.groups === true
  const { setSuggestions } = useSiteActions(site.name)
  const setting = site.suggest ?? OFF
  const [problem, setProblem] = useState<string | null>(null)
  const id = useId()
  const busy = setSuggestions.isPending

  const save = async (next: { level: SuggestLevel; emails?: string[]; groups?: string[] }) => {
    setProblem(null)
    try {
      await setSuggestions.mutateAsync(
        next.level === 'people'
          ? { level: 'people', emails: next.emails ?? [], groups: next.groups ?? [] }
          : { level: next.level }
      )
      return true
    } catch (error) {
      setProblem(peopleErrorMessage(error))
      return false
    }
  }

  const pickerId = `${id}-people`
  return (
    <SiteSection
      title="Who can suggest edits"
      description="People you choose change text, lists and tables in place on the review page. Nothing they type reaches the site until you take it in: with your next publish, or with Publish accepted on the review page."
    >
      <fieldset className="flex flex-col gap-1.5">
        <legend className="sr-only">Who can suggest edits</legend>
        {(['off', 'people', 'everyone'] as const).map(level => {
          const selected = setting.level === level
          const descId = `${id}-${level}`
          return (
            <div key={level} className="choice-option">
              <label className="flex cursor-pointer items-start gap-2.5 px-3 py-2">
                <input
                  type="radio"
                  name={`${id}-suggest`}
                  value={level}
                  className="radio radio-sm radio-primary mbs-0.5 shrink-0"
                  checked={selected}
                  disabled={busy}
                  aria-describedby={descId}
                  {...(level === 'people' ? { 'aria-controls': pickerId } : {})}
                  onChange={() =>
                    void save(
                      level === 'people'
                        ? {
                            level,
                            emails: setting.emails.map(e => e.email),
                            groups: setting.groups.map(g => g.slug),
                          }
                        : { level }
                    )
                  }
                />
                <span className="flex min-w-0 flex-col">
                  <span className="text-sm font-medium">{SUGGEST_LABELS[level]}</span>
                  <span id={descId} className="text-xs text-muted">
                    {DESCRIPTIONS[level]}
                  </span>
                </span>
              </label>
              {level === 'people' && selected && (
                <div
                  id={pickerId}
                  role="group"
                  aria-label="People and teams who can suggest edits"
                  className="pbe-3 ps-10 pe-3"
                >
                  <PeoplePicker
                    emails={setting.emails}
                    named={setting.groups}
                    emailsMax={SUGGEST_EMAILS_MAX}
                    groupsMax={SUGGEST_GROUPS_MAX}
                    groupsOn={groupsOn}
                    what="suggesters"
                    busy={busy}
                    problem={problem}
                    onProblem={setProblem}
                    onChange={next => save({ level: 'people', ...next })}
                    hint={describeSuggest(setting)}
                  />
                </div>
              )}
            </div>
          )
        })}
      </fieldset>
      {problem && setting.level !== 'people' && (
        <p className="text-xs text-error" role="alert">
          {problem}
        </p>
      )}
      <p className="flex items-start gap-1.5 text-xs text-muted">
        <InformationCircleIcon className="h-4 w-4 shrink-0" aria-hidden />
        <span>
          Owners and publishers can always suggest unless it’s Nobody, and only they take
          suggestions in. Paths follow this setting.
        </span>
      </p>
    </SiteSection>
  )
}
