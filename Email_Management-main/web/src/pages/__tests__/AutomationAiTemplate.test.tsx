import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../components/ui';

const crmAutomationsApi = vi.hoisted(() => ({ aiTemplateChat: vi.fn(), aiTemplatePreview: vi.fn(), aiWrite: vi.fn() }));
vi.mock('../../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/api')>()),
  crmAutomationsApi,
}));

import { AiWriteButton } from '../CrmAutomationBuilder';

const TEMPLATE = {
  guide: 'Remind them of the first email, mention their company, ask for a 15-minute call. Friendly, under 70 words.',
  subject: '',
  example: 'Hi {{first_name}},\n\nQuick follow-up on my note about {{company}}. Worth a 15-minute call?\n\nBest',
};

describe('automation builder: "Write with AI" finalizes a template in a dialog', () => {
  beforeEach(() => vi.resetAllMocks());

  it('chats, shows samples for real leads, and puts the finalized template on the email step', async () => {
    const user = userEvent.setup();
    crmAutomationsApi.aiTemplateChat.mockResolvedValue({ reply: 'Here is the template.', template: TEMPLATE });
    crmAutomationsApi.aiTemplatePreview.mockResolvedValue({
      samples: [{ to: 'Ali Raza <ali@acme.pk>', subject: '', body: 'Hi Ali,\n\nQuick follow-up on my note about Acme. Worth a 15-minute call?\n\nBest', failed: false }],
      sample: false,
    });
    const onChange = vi.fn();
    const step = { id: 's2', type: 'email' as const, subject: '', body: 'Hi {{first_name}},\n\nA quick follow-up.\n\nBest' };
    render(
      <ToastProvider>
        <AiWriteButton ai={{ automationId: 7, followUpNumber: 2, previous: [] }} kind="campaign" step={step} canThread onChange={onChange} />
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: /write with ai/i }));
    await user.type(screen.getByLabelText('Your message to the AI'), 'short reminder that asks for a call');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(screen.getByLabelText('Template rules').textContent).toContain('15-minute call'));
    expect(crmAutomationsApi.aiTemplateChat).toHaveBeenCalledWith({
      automationId: 7,
      followUpNumber: 2,
      needsSubject: false,
      messages: [{ role: 'user', content: 'short reminder that asks for a call' }],
      current: null,
    });

    await user.click(screen.getByRole('button', { name: /show samples for real leads/i }));
    expect(await screen.findByText(/To: Ali Raza <ali@acme.pk>/)).toBeTruthy();

    await user.click(screen.getByRole('button', { name: /use this template/i }));
    expect(onChange).toHaveBeenCalledWith({ ...step, aiTemplate: JSON.stringify(TEMPLATE), body: TEMPLATE.example, subject: '' });
  });
});
