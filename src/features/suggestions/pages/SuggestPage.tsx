import React, { FormEvent, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { BookOpen, Loader2, LockKeyhole, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  checkWhatsappVerification,
  prepareWhatsappLaunch,
  startWhatsappVerification,
  useVerifiedWhatsappSession,
  VerifiedWhatsappNotice,
  WhatsappApprovalPanel,
  type WhatsappVerificationChallenge,
} from '@/features/verification';

// Keep in step with SITE_SUGGESTION_MAX_LENGTH on the server.
const SUGGESTION_MAX_LENGTH = 1400;

export function SuggestPage() {
  const [message, setMessage] = useState('');
  const [formError, setFormError] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [challenge, setChallenge] = useState<WhatsappVerificationChallenge | null>(null);
  const [autoLaunchFailed, setAutoLaunchFailed] = useState(false);
  const { session, isLoading: isLoadingSession, forget, refresh } = useVerifiedWhatsappSession();

  useEffect(() => {
    document.title = 'Suggest a change | San Mateo Love';
  }, []);

  const complete = async (approved: WhatsappVerificationChallenge) => {
    await checkWhatsappVerification(approved);
    setMessage('');
    setChallenge(null);
    setSubmitted(true);
    if (approved.requiresWhatsappApproval) void refresh();
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (challenge || isSubmitting) return;
    setSubmitted(false);
    if (!message.trim()) {
      setFormError('Write your suggestion before submitting.');
      return;
    }

    setFormError('');
    setIsSubmitting(true);
    // Open the window during the click, before waiting on the network, so that
    // browsers don't block it as a pop-up.
    const whatsappLaunch = session.authenticated ? null : prepareWhatsappLaunch();
    try {
      const started = await startWhatsappVerification({
        actionType: 'site_suggestion',
        payload: { message: message.trim() },
      });
      if (started.requiresWhatsappApproval) {
        setAutoLaunchFailed(!whatsappLaunch?.open(started.whatsappUrl));
        setChallenge(started);
      } else {
        whatsappLaunch?.cancel();
        await complete(started);
      }
    } catch (error) {
      whatsappLaunch?.cancel();
      setFormError(error instanceof Error ? error.message : 'Your suggestion could not be sent. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="directory-page min-h-screen pb-12">
      <div className="directory-container py-3 sm:py-5">
        <nav aria-label="Main navigation" className="directory-nav">
          <Link aria-label="San Mateo Love home" className="directory-wordmark" to="/">
            <img alt="" className="h-11 w-11 rounded-xl object-cover shadow-sm" src="/SanMateo_love_logo2_sm.jpg" />
            <span className="font-header text-lg font-semibold leading-tight text-[var(--directory-ink)]">
              San Mateo Love
            </span>
          </Link>
          <div className="flex items-center gap-1 sm:gap-2">
            <Link className="directory-nav-link" to="/">
              <Users aria-hidden="true" className="h-4 w-4" />
              <span className="sr-only sm:not-sr-only">Directory</span>
            </Link>
            <Link className="directory-nav-link" to="/wiki">
              <BookOpen aria-hidden="true" className="h-4 w-4" />
              <span className="sr-only sm:not-sr-only">Wiki</span>
            </Link>
          </div>
        </nav>

        <main className="mx-auto mt-6 max-w-xl rounded-[1.75rem] border border-white/80 bg-white/90 p-5 shadow-sm sm:mt-10 sm:p-8">
          <h1 className="font-header text-3xl font-semibold text-[var(--directory-ink)]">Suggest a change</h1>
          <p className="mt-2 text-sm leading-relaxed text-[var(--directory-muted)] sm:text-base">
            Something to fix, add, or improve on this site? Tell us in your own words.
          </p>

          <form className="mt-6 space-y-5" noValidate onSubmit={handleSubmit}>
            <div className="space-y-2">
              <Label htmlFor="suggestion">Your suggestion</Label>
              <Textarea
                disabled={isSubmitting || Boolean(challenge)}
                id="suggestion"
                maxLength={SUGGESTION_MAX_LENGTH}
                onChange={(event) => setMessage(event.target.value)}
                rows={7}
                value={message}
              />
            </div>

            {!challenge && (isLoadingSession ? (
              <p className="text-sm text-gray-500">Checking this device’s WhatsApp verification…</p>
            ) : session.authenticated ? (
              <VerifiedWhatsappNotice
                onForget={async () => {
                  try {
                    await forget();
                  } catch (error) {
                    setFormError(error instanceof Error ? error.message : 'We could not change the verified number.');
                  }
                }}
                session={session}
              />
            ) : (
              <p className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs leading-relaxed text-emerald-950">
                <LockKeyhole aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                To submit, send Machu the ready-made WhatsApp message. Your number goes privately to the site’s administrator with your suggestion, and this device will be remembered for 30 days.
              </p>
            ))}

            {challenge && (
              <WhatsappApprovalPanel
                autoLaunchFailed={autoLaunchFailed}
                challenge={challenge}
                onApproved={() => complete(challenge)}
                onReset={() => {
                  setChallenge(null);
                  setAutoLaunchFailed(false);
                  setFormError('');
                }}
              />
            )}

            <div aria-live="polite">
              {formError && <p className="text-sm font-medium text-red-600" role="alert">{formError}</p>}
              {submitted && <p className="text-sm font-medium text-green-700">Thank you! Your suggestion was submitted.</p>}
            </div>

            {!challenge && (
              <Button className="h-12 w-full rounded-xl text-base" disabled={isSubmitting || isLoadingSession} type="submit">
                {isSubmitting && <Loader2 aria-hidden="true" className="animate-spin" />}
                {session.authenticated ? 'Submit' : 'Submit with WhatsApp'}
              </Button>
            )}
          </form>
        </main>
      </div>
    </div>
  );
}

export default SuggestPage;
