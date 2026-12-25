import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { SuggestPage } from '@/features/suggestions/pages/SuggestPage';
import {
  checkWhatsappVerification,
  getVerifiedWhatsappSession,
  getWhatsappVerificationStatus,
  prepareWhatsappLaunch,
  startWhatsappVerification,
} from '@/features/verification/verificationApi';

jest.mock('@/features/verification/verificationApi', () => ({
  checkWhatsappVerification: jest.fn(),
  forgetVerifiedWhatsappSession: jest.fn(),
  getVerifiedWhatsappSession: jest.fn(),
  getWhatsappVerificationStatus: jest.fn(),
  prepareWhatsappLaunch: jest.fn(),
  startWhatsappVerification: jest.fn(),
}));

const challenge = {
  actionId: 'action-1',
  actionToken: 'token-1',
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  requiresWhatsappApproval: true,
  verificationMethod: 'whatsapp_inbound' as const,
  whatsappUrl: 'https://wa.me/15555550100?text=VERIFY',
};
const launch = { open: jest.fn(() => true), cancel: jest.fn() };

const renderPage = () => render(<MemoryRouter><SuggestPage /></MemoryRouter>);

describe('Suggest page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(prepareWhatsappLaunch).mockReturnValue(launch);
    jest.mocked(getVerifiedWhatsappSession).mockResolvedValue({ authenticated: false });
    jest.mocked(startWhatsappVerification).mockResolvedValue(challenge);
    jest.mocked(checkWhatsappVerification).mockResolvedValue({ status: 'approved', actionType: 'site_suggestion' });
  });

  test('submits only after the WhatsApp approval', async () => {
    let status: 'waiting' | 'verified' = 'waiting';
    jest.mocked(getWhatsappVerificationStatus).mockImplementation(async () => ({ status, expiresAt: challenge.expiresAt }));
    renderPage();
    const submit = await screen.findByRole('button', { name: 'Submit with WhatsApp' });
    await userEvent.click(submit);
    expect(await screen.findByRole('alert')).toHaveTextContent('Write your suggestion');
    expect(startWhatsappVerification).not.toHaveBeenCalled();

    await userEvent.type(screen.getByLabelText('Your suggestion'), 'Add a tide chart');
    await userEvent.click(submit);
    expect(await screen.findByText('Approve with Machu in WhatsApp')).toBeInTheDocument();
    expect(startWhatsappVerification).toHaveBeenCalledWith({
      actionType: 'site_suggestion',
      payload: { message: 'Add a tide chart' },
    });
    expect(launch.open).toHaveBeenCalledWith(challenge.whatsappUrl);
    expect(checkWhatsappVerification).not.toHaveBeenCalled();

    status = 'verified';
    window.dispatchEvent(new Event('focus'));
    expect(await screen.findByText(/Your suggestion was submitted/)).toBeInTheDocument();
    expect(checkWhatsappVerification).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Your suggestion')).toHaveValue('');
  });

  test('a remembered device submits without opening WhatsApp', async () => {
    jest.mocked(getVerifiedWhatsappSession).mockResolvedValue({ authenticated: true, phoneEnding: '0108' });
    jest.mocked(startWhatsappVerification).mockResolvedValue({
      ...challenge, requiresWhatsappApproval: false, verificationMethod: 'trusted_session', whatsappUrl: null,
    });
    renderPage();
    expect(await screen.findByText(/number ending in 0108/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Your suggestion'), 'Add a tide chart');
    await userEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => expect(checkWhatsappVerification).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Your suggestion was submitted/)).toBeInTheDocument();
    expect(prepareWhatsappLaunch).not.toHaveBeenCalled();
  });
});
