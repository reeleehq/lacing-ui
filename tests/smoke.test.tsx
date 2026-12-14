import App from '@/App';
import { makeHandlers } from '@/mocks/handlers';
import { server } from '@/mocks/server';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

afterEach(() => server.resetHandlers());

describe('App smoke', () => {
  it('renders, lists empty, creates an annotation through MSW', async () => {
    // The server holds an annotation only on a tier it has (lacing#217).
    server.use(
      ...makeHandlers({
        tiers: [{ name: 'words', stereotype: 'NONE', parent: null, metadata: {} }],
      }),
    );
    render(<App />);
    expect(screen.getByText('lacing')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/none yet/)).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: /create/i }));

    await waitFor(() => expect(screen.queryByText(/none yet/)).not.toBeInTheDocument());
    const list = screen.getByRole('list', { name: 'Annotation list' });
    expect(within(list).getByText(/words/)).toBeInTheDocument();
  });

  it('creates on the first tier there is, and offers nothing to create on without one', async () => {
    server.use(
      ...makeHandlers({
        tiers: [{ name: 'phrases', stereotype: 'NONE', parent: null, metadata: {} }],
      }),
    );
    const { unmount } = render(<App />);
    await waitFor(() => expect(screen.getByText(/none yet/)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('button', { name: /^create$/i })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: /^create$/i }));
    const list = await screen.findByRole('list', { name: 'Annotation list' });
    await waitFor(() => expect(within(list).getByText(/phrases/)).toBeInTheDocument());
    unmount();

    server.use(...makeHandlers());
    render(<App />);
    await waitFor(() => expect(screen.getByText(/No tier yet/)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^create$/i })).toBeDisabled();
  });
});
