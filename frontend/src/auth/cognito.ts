import { Amplify } from 'aws-amplify';
import {
  confirmResetPassword,
  confirmSignUp,
  fetchAuthSession,
  fetchUserAttributes,
  updateUserAttribute,
  deleteUserAttributes,
  getCurrentUser,
  resetPassword,
  signIn,
  signOut,
  signUp,
} from 'aws-amplify/auth';
import { config, hasAuthConfig } from '../config';

let configured = false;

function configure(): void {
  if (configured) return;

  if (!hasAuthConfig) {
    throw new Error('Missing Cognito configuration.');
  }

  Amplify.configure({
    Auth: {
      Cognito: {
        userPoolId: config.cognitoUserPoolId,
        userPoolClientId: config.cognitoClientId,
      },
    },
  });

  configured = true;
}

export interface AccountView {
  label: string;
  email?: string;
  displayName?: string;
  mode: 'demo' | 'cognito';
}

async function accountView(label: string): Promise<AccountView> {
  // Keep the existing account label for internal identity; email is presentation only.
  let email = label.includes('@') ? label.trim() : undefined;
  let displayName: string | undefined;
  try {
    const attributes = await fetchUserAttributes();
    email = attributes['email']?.trim() || email;
    displayName = attributes['name']?.trim();
  } catch {
    // Profile reads may be restricted. Do not prevent sign-in.
  }
  if (!email) {
    try {
      const session = await fetchAuthSession();
      const claim = session.tokens?.idToken?.payload['email'];
      if (typeof claim === 'string' && claim.trim()) email = claim.trim();
    } catch {
      // Keep the account usable even if the optional email claim is unavailable.
    }
  }
  return {
    label,
    mode: 'cognito',
    ...(email ? { email } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

/**
 * AWS Cognito authentication.
 * No permanent AWS credentials or client secrets are stored in the browser.
 */
export const cognitoAuth = {
  async currentUser(): Promise<AccountView | null> {
    configure();

    try {
      const user = await getCurrentUser();

      return await accountView(user.username);
    } catch {
      return null;
    }
  },

  async login(email: string, password: string): Promise<AccountView> {
    configure();

    const result = await signIn({
      username: email,
      password,
    });

    if (!result.isSignedIn) {
      throw new Error('Additional sign-in step required; ask your team to configure the flow.');
    }

    return accountView(email);
  },

  async register(email: string, password: string): Promise<void> {
    configure();

    await signUp({
      username: email,
      password,
      options: {
        userAttributes: {
          email,
        },
      },
    });
  },

  async confirm(email: string, code: string): Promise<void> {
    configure();

    await confirmSignUp({
      username: email,
      confirmationCode: code,
    });
  },

  /**
   * Request a password reset verification code.
   * Cognito sends the code to the user's configured recovery destination.
   */
  async forgotPassword(email: string): Promise<void> {
    configure();

    await resetPassword({
      username: email,
    });
  },

  /**
   * Confirm the reset using the verification code and new password.
   */
  async confirmForgotPassword(email: string, code: string, newPassword: string): Promise<void> {
    configure();

    await confirmResetPassword({
      username: email,
      confirmationCode: code,
      newPassword,
    });
  },

  async saveDisplayName(value: string): Promise<void> {
    configure();
    const name = value.trim();
    if (name.length > 80) throw new Error('Name is too long.');
    if (!name) {
      await deleteUserAttributes({ userAttributeKeys: ['name'] });
      return;
    }
    const output = await updateUserAttribute({
      userAttribute: { attributeKey: 'name', value: name },
    });
    if (output.nextStep.updateAttributeStep !== 'DONE')
      throw new Error('Name update needs additional verification.');
  },

  async logout(): Promise<void> {
    configure();

    await signOut();
  },

  async getAccessToken(): Promise<string> {
    configure();

    const session = await fetchAuthSession();
    const accessToken = session.tokens?.accessToken?.toString();

    if (!accessToken) {
      throw new Error('Sign in is required.');
    }

    return accessToken;
  },
};
