// DevTrack unit tests: invitation emails through EmailJS
import assert from 'node:assert';
import { getEmailConfig, inviteLinkFor, invitationEmailParams, sendInvitationEmail } from '../../src/inviteEmail.js';

const invitation = {
  id: 'inv-1',
  projectName: 'Shared App',
  inviterName: 'Ana Owner',
  inviterEmail: 'ana@team.io',
  inviteeName: 'ben',
  inviteeEmail: 'ben@team.io',
  role: 'Tester',
  token: 'abc+/=def',
  expiresAt: '2026-12-15T10:00:00.000Z'
};
const config = { serviceId: 'service_x', templateId: 'template_y', publicKey: 'pk_z' };

export async function runInviteEmailTests() {
  console.log('\n--- [UNIT TESTS] Invitation Emails (EmailJS) ---');

  // 1. Configuration
  assert.strictEqual(getEmailConfig({}), null, 'No email without configuration');
  assert.strictEqual(getEmailConfig({ VITE_EMAILJS_SERVICE_ID: 's', VITE_EMAILJS_TEMPLATE_ID: 't' }), null, 'All three values are required');
  assert.deepStrictEqual(
    getEmailConfig({ VITE_EMAILJS_SERVICE_ID: ' "service_x" ', VITE_EMAILJS_TEMPLATE_ID: 'template_y\n', VITE_EMAILJS_PUBLIC_KEY: "'pk_z'" }),
    config, 'Stray quotes and spaces from hosting dashboards are removed');
  console.log('✓ Email is only attempted when EmailJS is fully configured');

  // 2. Link and template values
  assert.strictEqual(inviteLinkFor(invitation, 'https://app.example/'), 'https://app.example/#/invite?token=abc%2B%2F%3Ddef', 'Token is URL-encoded');
  const params = invitationEmailParams(invitation, 'https://app.example/#/invite?token=t');
  assert.strictEqual(params.to_email, 'ben@team.io');
  assert.strictEqual(params.from_name, 'Ana Owner');
  assert.strictEqual(params.reply_to, 'ana@team.io');
  assert.strictEqual(params.project_name, 'Shared App');
  assert.strictEqual(params.role, 'Tester');
  assert.strictEqual(params.invite_link, 'https://app.example/#/invite?token=t');
  assert.strictEqual(params.invite_token, 'abc+/=def');
  assert.strictEqual(params.expires_on, 'December 15, 2026');
  assert.strictEqual(invitationEmailParams({ ...invitation, inviteeEmail: undefined, invitedEmail: 'c@team.io' }, 'x').to_email, 'c@team.io', 'Falls back to invitedEmail');
  console.log('✓ The email carries the recipient, sender, project, role, link and expiry');

  // 3. Sending
  const calls = [];
  const ok = await sendInvitationEmail(invitation, { config, link: 'L', fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: true, text: async () => 'OK' }; } });
  assert.deepStrictEqual(ok, { sent: true });
  assert.strictEqual(calls[0].url, 'https://api.emailjs.com/api/v1.0/email/send');
  const body = JSON.parse(calls[0].init.body);
  assert.strictEqual(body.service_id, 'service_x');
  assert.strictEqual(body.template_id, 'template_y');
  assert.strictEqual(body.user_id, 'pk_z');
  assert.strictEqual(body.template_params.to_email, 'ben@team.io');
  assert.strictEqual(body.template_params.invite_link, 'L');
  console.log('✓ A configured invitation is posted to EmailJS');

  // 4. Failures never throw
  let called = false;
  assert.deepStrictEqual(await sendInvitationEmail(invitation, { config: null, fetchImpl: async () => { called = true; } }), { sent: false, reason: 'not-configured' });
  assert.ok(!called, 'Nothing is sent without configuration');
  const rejected = await sendInvitationEmail(invitation, { config, fetchImpl: async () => ({ ok: false, status: 400, text: async () => 'The template ID is invalid' }) });
  assert.deepStrictEqual(rejected, { sent: false, reason: 'The template ID is invalid' });
  const offline = await sendInvitationEmail(invitation, { config, fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
  assert.deepStrictEqual(offline, { sent: false, reason: 'Failed to fetch' });
  const hung = await sendInvitationEmail(invitation, { config, timeoutMs: 30, fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))) });
  assert.deepStrictEqual(hung, { sent: false, reason: 'the email service did not respond' });
  const noToken = await sendInvitationEmail({ ...invitation, token: '' }, { config, fetchImpl: async () => { throw new Error('should not send'); } });
  assert.strictEqual(noToken.sent, false);
  console.log('✓ Email failures are reported, never thrown, and a hung request times out');

  console.log('✓ All 4 Invitation Email tests PASSED!\n');
}
