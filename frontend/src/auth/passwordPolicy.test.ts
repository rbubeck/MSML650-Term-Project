import { describe, expect, it } from 'vitest';
import { parsePasswordPolicy, passwordFeedback, passwordRules } from './passwordPolicy';

const policy = {
  MinimumLength: 8,
  RequireUppercase: true,
  RequireLowercase: true,
  RequireNumbers: true,
  RequireSymbols: true,
};
describe('password checklist', () => {
  it('updates each condition independently', () => {
    const checks = (value: string) =>
      Object.fromEntries(passwordRules(value, policy).map(({ id, met }) => [id, met]));
    expect(checks('')).toEqual({
      length: false,
      upper: false,
      lower: false,
      number: false,
      symbol: false,
    });
    expect(checks('A')).toMatchObject({ upper: true, lower: false, symbol: false });
    expect(checks('Ab!')).toMatchObject({ upper: true, lower: true, symbol: true, number: false });
    expect(Object.values(checks('Abcdef1!')).every(Boolean)).toBe(true);
  });
  it('uses the configured minimum and enabled character checks', () => {
    const custom = { ...policy, MinimumLength: 12, RequireSymbols: false };
    expect(parsePasswordPolicy(JSON.stringify(custom))).toEqual(custom);
    expect(passwordRules('Abcdef1234', custom).map(({ id }) => id)).not.toContain('symbol');
    expect(passwordRules('Abcdef1234', custom)[0]?.met).toBe(false);
    expect(parsePasswordPolicy('{"MinimumLength":0}')).toBeUndefined();
  });
  it('never includes the submitted password in the error guidance', () => {
    const value = 'secret-example-value';
    expect(passwordFeedback(value)).not.toContain(value);
  });
});
