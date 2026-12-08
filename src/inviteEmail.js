// Invitation emails, sent from the browser through EmailJS (emailjs.com).
// Configure with VITE_EMAILJS_SERVICE_ID, VITE_EMAILJS_TEMPLATE_ID and
// VITE_EMAILJS_PUBLIC_KEY. Without them invitations still work through the
// in-app inbox and the copyable invite link; only the email is skipped.

const EMAILJS_ENDPOINT = 'https://api.emailjs.com/api/v1.0/email/send';

// Hosting dashboards sometimes keep pasted quotes or spaces around values.
const clean = (value) => (typeof value === 'string' ? value.trim().replace(/^["']|["']$/g, '').trim() : '');

export function getEmailConfig(env = import.meta.env || {}) {
  const serviceId = clean(env.VITE_EMAILJS_SERVICE_ID);
  const templateId = clean(env.VITE_EMAILJS_TEMPLATE_ID);
  const publicKey = clean(env.VITE_EMAILJS_PUBLIC_KEY);
  return serviceId && templateId && publicKey ? { serviceId, templateId, publicKey } : null;
}

export function inviteLinkFor(invitation, base = `${globalThis.location?.origin || ''}${globalThis.location?.pathname || '/'}`) {
  return `${base}#/invite?token=${encodeURIComponent(invitation.token || '')}`;
}

// Values available to the EmailJS template as {{name}}.
export function invitationEmailParams(invitation, link) {
  const expires = new Date(invitation.expiresAt);
  return {
    to_email: invitation.inviteeEmail || invitation.invitedEmail || '',
    to_name: invitation.inviteeName || '',
    from_name: invitation.inviterName || invitation.invitedBy || 'A teammate',
    reply_to: invitation.inviterEmail || '',
    project_name: invitation.projectName || 'a project',
    role: invitation.role || 'Developer',
    invite_link: link,
    invite_token: invitation.token || '',
    expires_on: isNaN(expires) ? '' : expires.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
  };
}

// Never throws. Resolves to { sent: true }, { sent: false, reason: 'not-configured' }
// or { sent: false, reason: <what went wrong> }.
export async function sendInvitationEmail(invitation, {
  config = getEmailConfig(),
  fetchImpl = globalThis.fetch,
  link = inviteLinkFor(invitation),
  timeoutMs = 10000
} = {}) {
  if (!config) return { sent: false, reason: 'not-configured' };
  if (!invitation?.token || !(invitation.inviteeEmail || invitation.invitedEmail)) return { sent: false, reason: 'the invitation is missing its link or address' };

  // A blocked network must not leave the invite form spinning.
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(EMAILJS_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        service_id: config.serviceId,
        template_id: config.templateId,
        user_id: config.publicKey,
        template_params: invitationEmailParams(invitation, link)
      }),
      signal: controller?.signal
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { sent: false, reason: (text || `HTTP ${res.status}`).slice(0, 200) };
    }
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: err?.name === 'AbortError' ? 'the email service did not respond' : (err?.message || 'network error') };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
