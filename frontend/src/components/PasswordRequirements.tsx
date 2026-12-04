import { CheckCircle2, CircleX } from 'lucide-react';
import { configuredPolicy, passwordRules } from '../auth/passwordPolicy';

export function PasswordRequirements({ password }: { password: string }) {
  const rules = passwordRules(password);
  const allMet = rules.every((rule) => rule.met);
  return (
    <div className="cs-password-requirements" id="cs-password-requirements">
      <p className="cs-password-heading">
        {configuredPolicy ? 'Password requirements' : 'Recommended password requirements'}
      </p>
      <div className="cs-password-meter" aria-hidden="true">
        {rules.map((rule) => (
          <span key={rule.id} className={rule.met ? 'met' : 'missing'} />
        ))}
      </div>
      <ul>
        {rules.map((rule) => {
          const Icon = rule.met ? CheckCircle2 : CircleX;
          return (
            <li key={rule.id} className={rule.met ? 'met' : 'missing'}>
              <Icon size={15} aria-hidden="true" />
              <span>{rule.label}</span>
              <span className="cs-rule-status">{rule.met ? 'Met' : 'Missing'}</span>
            </li>
          );
        })}
      </ul>
      <p className="cs-password-summary" aria-live="polite">
        {allMet
          ? 'All listed checks met.'
          : `${rules.filter((rule) => rule.met).length} of ${rules.length} checks met.`}
        {!configuredPolicy && ' Your account policy may differ.'}
      </p>
    </div>
  );
}
