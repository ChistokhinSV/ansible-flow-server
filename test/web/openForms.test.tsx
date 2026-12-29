// A form open for one thing when Change is pressed on another: the next form is the other's own, and
// typing in the first is not dropped without a word.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StreamsPage } from '../../src/web/streams';

const sink = (id: string, name: string, host: string) => ({
  id,
  name,
  type: 'syslog',
  enabled: true,
  audit: true,
  runs: true,
  syslog: {
    host,
    port: 6514,
    transport: 'tls',
    facility: 13,
    enterprise: 32473,
    bom: true,
    framing: 'octet',
  },
  maxBacklog: 100000,
  maxAgeDays: 7,
  status: { state: 'ok', backlog: 0, dropped: 0 },
  createdAt: '2026-11-23T09:00:00.000Z',
  updatedAt: '2026-11-23T09:00:00.000Z',
});
let sent: { url: string; body: { syslog?: { host?: string } } }[];
let questions: string[];
let answer: boolean;
beforeEach(() => {
  sent = [];
  questions = [];
  answer = false;
  vi.stubGlobal('confirm', (question: string) => {
    questions.push(question);
    return answer;
  });
  const sinks = [
    sink('s1', 'Main log', 'log-01.example.com'),
    sink('s2', 'Archive', 'log-02.example.com'),
  ];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    if (init.method === 'PATCH') sent.push({ url, body: JSON.parse(String(init.body)) });
    return {
      ok: true,
      status: 200,
      json: async () => (init.method === 'PATCH' ? sinks[1] : sinks),
    } as Response;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('Change on another destination opens its own settings, and Save sends those', async () => {
  render(<StreamsPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Change Main log' }));
  const host = () => screen.getByLabelText('Receiver') as HTMLInputElement;
  expect(host().value).toBe('log-01.example.com');
  fireEvent.click(screen.getByRole('button', { name: 'Change Archive' }));
  await screen.findByRole('heading', { name: /Archive/ });
  expect(questions).toEqual([]);
  expect(host().value).toBe('log-02.example.com');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]?.url).toContain('/admin/streams/s2');
  expect(sent[0]?.body.syslog?.host).toBe('log-02.example.com');
});

it('asks before typing in the open form goes', async () => {
  render(<StreamsPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Change Main log' }));
  fireEvent.change(screen.getByLabelText('Receiver'), { target: { value: 'log-09.example.com' } });
  fireEvent.click(screen.getByRole('button', { name: 'Change Archive' }));
  await waitFor(() => expect(questions).toHaveLength(1));
  expect((screen.getByLabelText('Receiver') as HTMLInputElement).value).toBe('log-09.example.com');
  expect(screen.getByRole('heading', { name: /Main log/ })).toBeTruthy();
  answer = true;
  fireEvent.click(screen.getByRole('button', { name: 'Change Archive' }));
  await screen.findByRole('heading', { name: /Archive/ });
});
