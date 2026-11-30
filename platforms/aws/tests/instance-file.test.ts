import { describe, expect, it } from 'vitest'
import { parseInstanceConfig } from '../scripts/instance-config.mjs'

describe('FLING_INSTANCE_CONFIG (what scripts/build.mjs writes as instance.json)', () => {
  it('takes a flat object of ENV_STYLE keys', () => {
    expect(parseInstanceConfig('{"INSTANCE_NAME":"Acme","LIVE":false}')).toEqual({
      INSTANCE_NAME: 'Acme',
      LIVE: false,
    })
    expect(() => parseInstanceConfig('{"lower":"x"}')).toThrow(/ENV_STYLE/)
    expect(() => parseInstanceConfig('{"A":{"b":1}}')).toThrow(/ENV_STYLE/)
  })

  it('refuses mail settings: email is set in the Terraform mail variable', () => {
    for (const key of ['MAIL_DRIVER', 'MAIL_FROM', 'SES_CONFIGURATION_SET']) {
      expect(() => parseInstanceConfig(JSON.stringify({ [key]: 'x' }))).toThrow(
        new RegExp(`${key} is not allowed`)
      )
    }
  })
})
