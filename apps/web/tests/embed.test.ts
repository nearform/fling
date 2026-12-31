import { describe, expect, it } from 'vitest'
import { isEmbedded } from '../src/lib/embed'

describe('the review page in a frame', () => {
  it('is told apart by its address alone', () => {
    expect(isEmbedded('/embed/review/deck')).toBe(true)
    for (const path of ['/review/deck', '/', '/sites/embed', '/embed']) {
      expect(isEmbedded(path)).toBe(false)
    }
  })
})
