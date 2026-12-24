import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ProviderHero } from '@/features/directory/components/provider/ProviderHero';
import { ProviderReviews } from '@/features/directory/components/provider/ProviderReviews';
import { ReviewForm } from '@/features/directory/components/provider/ReviewForm';
import { ContactForm } from '@/features/directory/components/ContactForm';
import { ProviderPage } from '@/features/directory/pages/ProviderPage';
import { Contact } from '@/features/directory/types/contact';
import { supabase } from '@/lib/supabase';
import * as ReviewsModule from '@/features/reviews';
import * as VerificationModule from '@/features/verification';
import {
  getVerifiedWhatsappSession,
  getWhatsappVerificationStatus,
} from '@/features/verification/verificationApi';

jest.mock('@/lib/supabase', () => ({
  supabase: { from: jest.fn() },
}));

jest.mock('@/features/reviews', () => ({
  ...jest.requireActual('@/features/reviews'),
  uploadReviewImages: jest.fn(),
  useProviderReviews: jest.fn(),
}));

jest.mock('@/features/verification', () => ({
  ...jest.requireActual('@/features/verification'),
  startWhatsappVerification: jest.fn(),
  checkWhatsappVerification: jest.fn(),
  completeVerifiedReview: jest.fn(),
}));

jest.mock('@/features/verification/verificationApi', () => ({
  ...jest.requireActual('@/features/verification/verificationApi'),
  getVerifiedWhatsappSession: jest.fn(),
  getWhatsappVerificationStatus: jest.fn(),
}));

const providerId = '11111111-1111-4111-8111-111111111111';
const verificationChallenge = {
  actionId: '7a279684-13b7-4df4-b0e0-ac68d41cd656',
  actionToken: 'verification_action_token_12345678901234567890',
  expiresAt: '2026-08-04T14:10:00.000Z',
  requiresWhatsappApproval: true,
  verificationMethod: 'whatsapp_inbound' as const,
  whatsappUrl: 'https://wa.me/15204473525?text=VERIFY',
};

const contact: Contact = {
  id: providerId,
  name: 'Efra Mechanic',
  category: 'Mechanic',
  description: 'Trusted mobile mechanic.',
  phone: '+506 8888-1212',
  website: 'www.example.com',
};

const popupReplace = jest.fn();
const popupClose = jest.fn();
const popupWindow = {
  closed: false,
  close: popupClose,
  location: { replace: popupReplace },
  opener: window,
} as unknown as Window;

describe('Provider experience', () => {
  beforeAll(() => {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: jest.fn((file: File) => `blob:${file.name}`),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: jest.fn(),
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    Object.defineProperty(window, 'open', {
      configurable: true,
      value: jest.fn(() => popupWindow),
      writable: true,
    });
    (URL.createObjectURL as jest.Mock).mockImplementation((file: File) => `blob:${file.name}`);
    (VerificationModule.startWhatsappVerification as jest.Mock).mockResolvedValue(verificationChallenge);
    (getVerifiedWhatsappSession as jest.Mock).mockResolvedValue({ authenticated: false });
    (getWhatsappVerificationStatus as jest.Mock).mockResolvedValue({
      status: 'verified',
      expiresAt: verificationChallenge.expiresAt,
    });
    (VerificationModule.checkWhatsappVerification as jest.Mock).mockResolvedValue({
      status: 'approved',
      actionType: 'provider_review',
      requiresCompletion: true,
    });
    (VerificationModule.completeVerifiedReview as jest.Mock).mockResolvedValue({
      status: 'approved',
      actionType: 'provider_review',
    });
  });

  test('makes WhatsApp the primary action and renders shareable provider details', () => {
    const onShare = jest.fn();

    render(
      <MemoryRouter>
        <ProviderHero
          averageRating={4.8}
          contact={contact}
          onShare={onShare}
          reviewCount={12}
        />
      </MemoryRouter>,
    );

    const whatsappLink = screen.getByRole('link', { name: /message on whatsapp/i });
    expect(whatsappLink).toHaveAttribute('href', expect.stringContaining('https://wa.me/50688881212?text='));
    expect(whatsappLink).toHaveAttribute('href', expect.stringContaining('San%20Mateo%20Love'));
    expect(screen.getByRole('link', { name: /visit website/i })).toHaveAttribute('href', 'https://www.example.com');
    expect(screen.getByText('4.8')).toBeInTheDocument();
    expect(screen.getByText('12 reviews')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /edit listing/i })).toHaveAttribute(
      'href',
      `/?edit=${providerId}`,
    );

    fireEvent.click(screen.getByRole('button', { name: /share/i }));
    expect(onShare).toHaveBeenCalledTimes(1);
  });

  test('normalizes scheme-less map links and rejects unsafe links', () => {
    const { rerender } = render(
      <MemoryRouter>
        <ProviderHero
          averageRating={0}
          contact={{ ...contact, mapUrl: 'maps.google.com/example' }}
          onShare={jest.fn()}
          reviewCount={0}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: /view map/i })).toHaveAttribute(
      'href',
      'https://maps.google.com/example',
    );

    rerender(
      <MemoryRouter>
        <ProviderHero
          averageRating={0}
          contact={{ ...contact, mapUrl: 'javascript:alert(1)' }}
          onShare={jest.fn()}
          reviewCount={0}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('link', { name: /view map/i })).not.toBeInTheDocument();
  });

  test('submits the intentionally short review form', async () => {
    const user = userEvent.setup();
    const onSubmit = jest.fn().mockResolvedValue(undefined);

    render(<ReviewForm onSubmit={onSubmit} providerId={providerId} />);

    expect(await screen.findByText(/remembered for 30 days/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/whatsapp number/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /post review with whatsapp/i }));
    expect(screen.getByRole('alert')).toHaveTextContent(/choose a star rating/i);

    await user.click(screen.getByRole('radio', { name: '5 stars' }));
    await user.type(screen.getByLabelText(/your experience/i), 'Showed up quickly and did great work.');
    await user.click(screen.getByRole('button', { name: /post review with whatsapp/i }));

    expect(window.open).toHaveBeenCalledWith('about:blank', '_blank');
    expect(popupReplace).toHaveBeenCalledWith(verificationChallenge.whatsappUrl);

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith({
        rating: 5,
        comment: 'Showed up quickly and did great work.',
        reviewerName: undefined,
        images: [],
      }, verificationChallenge);
    });
    expect(screen.getByText(/review is now part of the community rating/i)).toBeInTheDocument();
  });

  test('reuses a verified device and records the trusted phone without opening WhatsApp', async () => {
    const user = userEvent.setup();
    const onSubmit = jest.fn().mockResolvedValue(undefined);
    const trustedChallenge = {
      ...verificationChallenge,
      requiresWhatsappApproval: false,
      verificationMethod: 'trusted_session' as const,
      whatsappUrl: null,
    };
    (getVerifiedWhatsappSession as jest.Mock).mockResolvedValue({
      authenticated: true,
      phoneEnding: '1234',
      expiresAt: '2026-09-14T00:00:00.000Z',
    });
    (VerificationModule.startWhatsappVerification as jest.Mock).mockResolvedValue(trustedChallenge);

    render(<ReviewForm onSubmit={onSubmit} providerId={providerId} />);

    expect(await screen.findByText(/number ending in 1234/i)).toBeInTheDocument();
    expect(screen.getByText(/privately recorded with this action/i)).toBeInTheDocument();
    expect(screen.getByText(/save without messaging Machu again/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/whatsapp number/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: '5 stars' }));
    await user.click(screen.getByRole('button', { name: /^submit review$/i }));

    expect(VerificationModule.startWhatsappVerification).toHaveBeenCalledWith(expect.objectContaining({
      actionType: 'provider_review',
    }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ rating: 5, images: [] }),
      trustedChallenge,
    ));
    expect(window.open).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: /open machu in whatsapp/i })).not.toBeInTheDocument();
  });

  test('previews, removes, and submits optional review photos', async () => {
    const user = userEvent.setup();
    const onSubmit = jest.fn().mockResolvedValue(undefined);
    const firstImage = new File(['first'], 'before.jpg', { type: 'image/jpeg' });
    const secondImage = new File(['second'], 'after.webp', { type: 'image/webp' });

    render(<ReviewForm onSubmit={onSubmit} providerId={providerId} />);

    await user.upload(screen.getByLabelText(/photos/i), [firstImage, secondImage]);
    expect(screen.getByRole('img', { name: /preview 1: before.jpg/i })).toHaveAttribute('src', 'blob:before.jpg');
    expect(screen.getByRole('img', { name: /preview 2: after.webp/i })).toHaveAttribute('src', 'blob:after.webp');

    await user.click(screen.getByRole('button', { name: /remove before.jpg/i }));
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:before.jpg');
    expect(screen.queryByRole('img', { name: /before.jpg/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('radio', { name: '5 stars' }));
    await user.click(screen.getByRole('button', { name: /post review with whatsapp/i }));

    await waitFor(() => {
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        images: [secondImage],
      }), verificationChallenge);
    });
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:after.webp');
  });

  test('enforces the four-photo review limit', async () => {
    const user = userEvent.setup();
    const images = Array.from({ length: 5 }, (_, index) =>
      new File([String(index)], `photo-${index + 1}.png`, { type: 'image/png' }),
    );

    render(<ReviewForm onSubmit={jest.fn()} providerId={providerId} />);
    await user.upload(screen.getByLabelText(/photos/i), images);

    expect(screen.getAllByRole('img', { name: /preview/i })).toHaveLength(4);
    expect(screen.getByRole('alert')).toHaveTextContent(/up to 4 images/i);
  });

  test('rejects unsupported and oversized review photos', () => {
    const unsupportedImage = new File(['gif'], 'animated.gif', { type: 'image/gif' });
    const oversizedImage = new File(['large'], 'large.png', { type: 'image/png' });
    Object.defineProperty(oversizedImage, 'size', { value: (5 * 1024 * 1024) + 1 });

    render(<ReviewForm onSubmit={jest.fn()} providerId={providerId} />);
    fireEvent.change(screen.getByLabelText(/photos/i), {
      target: { files: [unsupportedImage, oversizedImage] },
    });

    expect(screen.getByRole('alert')).toHaveTextContent(/JPEG, PNG, or WebP/i);
    expect(screen.getByRole('alert')).toHaveTextContent(/5 MB or smaller/i);
    expect(screen.queryByRole('img', { name: /preview/i })).not.toBeInTheDocument();
  });

  test('verifies an editor before saving and preserves an unchanged provider image', async () => {
    const user = userEvent.setup();
    const onSave = jest.fn().mockResolvedValue(undefined);
    const existingImageUrl = 'https://example.com/provider-image.jpg';

    render(
      <ContactForm
        categories={['Mechanic']}
        contact={{ ...contact, image_url: existingImageUrl }}
        onCancel={jest.fn()}
        onSave={onSave}
      />,
    );

    expect(await screen.findByText(/to save these changes/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /save changes with whatsapp/i }));

    expect(window.open).toHaveBeenCalledWith('about:blank', '_blank');
    expect(popupReplace).toHaveBeenCalledWith(verificationChallenge.whatsappUrl);
    expect(VerificationModule.startWhatsappVerification).toHaveBeenCalledWith({
      actionType: 'provider_update',
      payload: expect.objectContaining({
        providerId,
        name: contact.name,
        imageChange: 'keep',
      }),
    });
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          id: contact.id,
          image_url: existingImageUrl,
          imageFile: null,
          removeLogo: false,
        }),
        { challenge: verificationChallenge },
      );
    });
  });

  test('saves provider edits directly from a trusted device', async () => {
    const user = userEvent.setup();
    const onSave = jest.fn().mockResolvedValue(undefined);
    const trustedChallenge = {
      ...verificationChallenge,
      requiresWhatsappApproval: false,
      verificationMethod: 'trusted_session' as const,
      whatsappUrl: null,
    };
    (getVerifiedWhatsappSession as jest.Mock).mockResolvedValue({
      authenticated: true,
      phoneEnding: '1234',
      expiresAt: '2026-09-14T00:00:00.000Z',
    });
    (VerificationModule.startWhatsappVerification as jest.Mock).mockResolvedValue(trustedChallenge);

    render(
      <ContactForm
        categories={['Mechanic']}
        contact={contact}
        onCancel={jest.fn()}
        onSave={onSave}
      />,
    );

    expect(await screen.findByText(/number ending in 1234/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/whatsapp number for verification/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^save changes$/i }));

    expect(VerificationModule.startWhatsappVerification).toHaveBeenCalledWith(expect.objectContaining({
      actionType: 'provider_update',
    }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ id: contact.id }),
      { challenge: trustedChallenge },
    ));
    expect(window.open).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: /open machu in whatsapp/i })).not.toBeInTheDocument();
  });

  test('keeps a WhatsApp retry link when automatic opening is blocked', async () => {
    const user = userEvent.setup();
    (window.open as jest.Mock).mockReturnValue(null);
    (getWhatsappVerificationStatus as jest.Mock).mockResolvedValue({
      status: 'waiting',
      expiresAt: verificationChallenge.expiresAt,
    });

    render(<ReviewForm onSubmit={jest.fn()} providerId={providerId} />);

    await user.click(screen.getByRole('radio', { name: '5 stars' }));
    await user.click(screen.getByRole('button', { name: /post review with whatsapp/i }));

    expect(await screen.findByText(/did not open automatically/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^open machu in whatsapp$/i })).toHaveAttribute(
      'href',
      verificationChallenge.whatsappUrl,
    );
  });

  test('requires verification before creating a new provider', async () => {
    const user = userEvent.setup();
    const onSave = jest.fn().mockResolvedValue(undefined);

    render(
      <ContactForm
        categories={['Service']}
        onCancel={jest.fn()}
        onSave={onSave}
      />,
    );

    await user.type(screen.getByLabelText(/provider or business name/i), 'New Neighbor Service');
    await user.type(screen.getByLabelText(/what do they help with/i), 'Friendly local repairs.');
    await user.type(screen.getByPlaceholderText(/local number/i), '88881212');
    await user.click(screen.getByRole('button', { name: /add provider with whatsapp/i }));

    expect(VerificationModule.startWhatsappVerification).toHaveBeenCalledWith({
      actionType: 'provider_create',
      payload: expect.objectContaining({
        name: 'New Neighbor Service',
        description: 'Friendly local repairs.',
        imageChange: 'none',
      }),
    });
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'New Neighbor Service', imageFile: null }),
      { challenge: verificationChallenge },
    ));
  });

  test('labels unnamed reviewers as anonymous', () => {
    render(
      <ProviderReviews
        averageRating={4}
        reviews={[
          {
            id: 'review-1',
            rating: 4,
            comment: 'Friendly and reliable.',
            reviewerName: null,
            createdAt: '2026-07-12T12:00:00.000Z',
            imageUrls: [
              'https://example.com/review-1.jpg',
              'https://example.com/review-2.webp',
            ],
          },
        ]}
      />,
    );

    expect(screen.getByText('Anonymous neighbor')).toBeInTheDocument();
    expect(screen.getByText('Friendly and reliable.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /view anonymous neighbor's review photo 1 of 2/i })).toHaveAttribute(
      'aria-haspopup',
      'dialog',
    );
    expect(screen.getAllByRole('img', { name: /anonymous neighbor's review photo/i })).toHaveLength(2);
  });

  test('loads a provider from its permanent route', async () => {
    const user = userEvent.setup();
    const reviewImage = new File(['work'], 'repair.jpg', { type: 'image/jpeg' });
    const reviewImagePath = `${providerId}/22222222-2222-4222-8222-222222222222.jpg`;
    const query = {
      select: jest.fn(),
      eq: jest.fn(),
      maybeSingle: jest.fn().mockResolvedValue({
        data: {
          id: providerId,
          title: 'Efra Mechanic',
          subtitle: 'Trusted mobile mechanic.',
          category: 'Mechanic',
          phone_number: '+506 8888-1212',
          website_url: 'www.example.com',
          map_url: null,
          image_url: null,
        },
        error: null,
      }),
    };
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    (supabase.from as jest.Mock).mockReturnValue(query);
    (ReviewsModule.useProviderReviews as jest.Mock).mockReturnValue({
      reviews: [],
      summary: { providerId, averageRating: 0, reviewCount: 0, ratingCounts: {} },
      isLoading: false,
      error: null,
      reload: jest.fn(),
    });
    (ReviewsModule.uploadReviewImages as jest.Mock).mockResolvedValue([reviewImagePath]);

    render(
      <MemoryRouter initialEntries={[`/provider/${providerId}`]}>
        <Routes>
          <Route element={<ProviderPage />} path="/provider/:providerId" />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: 'Efra Mechanic', level: 1 })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /message on whatsapp/i })).toHaveAttribute(
      'href',
      expect.stringContaining('https://wa.me/50688881212'),
    );
    expect(query.eq).toHaveBeenCalledWith('id', providerId);
    expect(screen.getByText(/be the first neighbor to share an experience/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /edit listing/i })).toHaveAttribute(
      'href',
      `/?edit=${providerId}`,
    );

    await user.upload(screen.getByLabelText(/photos/i), reviewImage);
    await user.click(screen.getByRole('radio', { name: '5 stars' }));
    await user.click(screen.getByRole('button', { name: /post review with whatsapp/i }));

    await waitFor(() => {
      expect(ReviewsModule.uploadReviewImages).toHaveBeenCalledWith(verificationChallenge, [reviewImage]);
      expect(VerificationModule.checkWhatsappVerification).toHaveBeenCalledWith(verificationChallenge);
      expect(VerificationModule.completeVerifiedReview).toHaveBeenCalledWith(
        verificationChallenge,
        [reviewImagePath],
      );
    });
  });

  test('does not save a review when its image upload fails', async () => {
    const user = userEvent.setup();
    const reviewImage = new File(['work'], 'repair.jpg', { type: 'image/jpeg' });
    const query = {
      select: jest.fn(),
      eq: jest.fn(),
      maybeSingle: jest.fn().mockResolvedValue({
        data: {
          id: providerId,
          title: 'Efra Mechanic',
          subtitle: 'Trusted mobile mechanic.',
          category: 'Mechanic',
          phone_number: '+506 8888-1212',
          website_url: null,
          map_url: null,
          image_url: null,
        },
        error: null,
      }),
    };
    query.select.mockReturnValue(query);
    query.eq.mockReturnValue(query);
    (supabase.from as jest.Mock).mockReturnValue(query);
    (ReviewsModule.useProviderReviews as jest.Mock).mockReturnValue({
      reviews: [],
      summary: { providerId, averageRating: 0, reviewCount: 0, ratingCounts: {} },
      isLoading: false,
      error: null,
      reload: jest.fn(),
    });
    (ReviewsModule.uploadReviewImages as jest.Mock).mockRejectedValue(
      new Error('Photos could not be uploaded. Please try again.'),
    );

    render(
      <MemoryRouter initialEntries={[`/provider/${providerId}`]}>
        <Routes>
          <Route element={<ProviderPage />} path="/provider/:providerId" />
        </Routes>
      </MemoryRouter>,
    );

    await screen.findByRole('heading', { name: 'Efra Mechanic', level: 1 });
    await user.upload(screen.getByLabelText(/photos/i), reviewImage);
    await user.click(screen.getByRole('radio', { name: '5 stars' }));
    await user.click(screen.getByRole('button', { name: /post review with whatsapp/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/photos could not be uploaded/i);
    expect(VerificationModule.completeVerifiedReview).not.toHaveBeenCalled();
    expect(screen.getByRole('img', { name: /preview 1: repair.jpg/i })).toBeInTheDocument();
  });
});
