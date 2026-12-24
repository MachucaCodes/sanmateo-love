import type {
  VerificationActionType,
  VerificationApproval,
  VerifiedWhatsappSession,
  WhatsappVerificationChallenge,
  WhatsappVerificationStatus,
} from './types';

export interface PendingWhatsappLaunch {
  cancel: () => void;
  open: (url: string | null) => boolean;
}

export const prepareWhatsappLaunch = (): PendingWhatsappLaunch => {
  let popup: Window | null = null;
  let navigated = false;

  try {
    popup = window.open('about:blank', '_blank');
    if (popup) popup.opener = null;
  } catch {
    popup = null;
  }

  return {
    cancel: () => {
      if (!navigated && popup && !popup.closed) popup.close();
    },
    open: (url) => {
      if (!url || !popup || popup.closed) {
        if (popup && !popup.closed) popup.close();
        return false;
      }

      try {
        popup.location.replace(url);
        navigated = true;
        return true;
      } catch {
        popup.close();
        return false;
      }
    },
  };
};

const postJson = async <T>(url: string, body: unknown): Promise<T> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
      ? data.error
      : 'WhatsApp verification is temporarily unavailable. Please try again.';
    throw new Error(message);
  }
  return data as T;
};

export const startWhatsappVerification = async (input: {
  actionType: VerificationActionType;
  payload: Record<string, unknown>;
}): Promise<WhatsappVerificationChallenge> => postJson('/bot/verify/start', input);

export const getVerifiedWhatsappSession = async (): Promise<VerifiedWhatsappSession> => {
  const response = await fetch('/bot/verify/session', { cache: 'no-store' });
  if (!response.ok) throw new Error('We could not check this device’s WhatsApp verification.');
  return response.json() as Promise<VerifiedWhatsappSession>;
};

export const forgetVerifiedWhatsappSession = async (): Promise<void> => {
  const response = await fetch('/bot/verify/session/forget', { method: 'POST' });
  if (!response.ok) throw new Error('We could not forget the verified WhatsApp number.');
};

export const checkWhatsappVerification = async (
  challenge: Pick<WhatsappVerificationChallenge, 'actionId' | 'actionToken'>,
): Promise<VerificationApproval & Record<string, unknown>> => postJson('/bot/verify/check', {
  actionId: challenge.actionId,
  actionToken: challenge.actionToken,
});

export const getWhatsappVerificationStatus = async (
  challenge: Pick<WhatsappVerificationChallenge, 'actionId' | 'actionToken'>,
): Promise<WhatsappVerificationStatus> => postJson('/bot/verify/status', {
  actionId: challenge.actionId,
  actionToken: challenge.actionToken,
});

export const completeVerifiedReview = async (
  challenge: Pick<WhatsappVerificationChallenge, 'actionId' | 'actionToken'>,
  imagePaths: string[],
): Promise<VerificationApproval & Record<string, unknown>> => postJson('/bot/verify/review/complete', {
  actionId: challenge.actionId,
  actionToken: challenge.actionToken,
  imagePaths,
});

export const completeVerifiedProviderWrite = async (
  challenge: Pick<WhatsappVerificationChallenge, 'actionId' | 'actionToken'>,
  imagePath: string | null,
): Promise<VerificationApproval & { provider: Record<string, unknown> }> => postJson(
  '/bot/verify/provider/complete',
  {
    actionId: challenge.actionId,
    actionToken: challenge.actionToken,
    imagePath,
  },
);

export const completeVerifiedWikiWrite = async (
  challenge: Pick<WhatsappVerificationChallenge, 'actionId' | 'actionToken'>,
): Promise<VerificationApproval & { page: Record<string, unknown> }> => postJson(
  '/bot/verify/wiki/complete',
  {
    actionId: challenge.actionId,
    actionToken: challenge.actionToken,
  },
);

const uploadVerifiedImage = async (
  url: string,
  challenge: Pick<WhatsappVerificationChallenge, 'actionId' | 'actionToken'>,
  file: File,
  label: string,
  extraHeaders: Record<string, string> = {},
): Promise<string> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': file.type,
      'X-Verification-Action-Id': challenge.actionId,
      'X-Verification-Action-Token': challenge.actionToken,
      ...extraHeaders,
    },
    body: file,
  });
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
      ? data.error
      : `The ${label} could not be uploaded. Please try again.`;
    throw new Error(message);
  }
  if (!data || typeof data !== 'object' || !('imagePath' in data) || typeof data.imagePath !== 'string') {
    throw new Error(`The ${label} upload returned an invalid response.`);
  }
  return data.imagePath;
};

export const uploadVerifiedProviderLogo = (
  challenge: Pick<WhatsappVerificationChallenge, 'actionId' | 'actionToken'>,
  file: File,
): Promise<string> => uploadVerifiedImage('/bot/verify/provider/logo', challenge, file, 'provider logo');

export const uploadVerifiedReviewPhoto = (
  challenge: Pick<WhatsappVerificationChallenge, 'actionId' | 'actionToken'>,
  file: File,
  index: number,
): Promise<string> => uploadVerifiedImage(
  '/bot/verify/review/photo',
  challenge,
  file,
  'review photo',
  { 'X-Review-Photo-Index': String(index) },
);
