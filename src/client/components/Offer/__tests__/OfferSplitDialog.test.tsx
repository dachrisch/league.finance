import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { OfferSplitDialog } from '../OfferSplitDialog';

// The seven lines from the real partially accepted offer (1523,90 €).
const lines = [
  { label: 'Oberliga Ost', detail: 'bis zu 20 Spieltage mit jeweils 6 Teams', amount: 900, kind: 'league' as const, leagueId: 16 },
  { label: 'U16 Sachsen', amount: 144, kind: 'league' as const, leagueId: 17 },
  { label: 'U16 Thüringen', amount: 216, kind: 'league' as const, leagueId: 18 },
  { label: 'U16 Sachsen-Anhalt', amount: 180, kind: 'league' as const, leagueId: 19 },
  { label: 'U13 Mitteldeutschland', amount: 122, kind: 'league' as const, leagueId: 20 },
  { label: 'U13 Mitteldeutschland', amount: 72, kind: 'league' as const, leagueId: 21 },
  { label: '15 % Rabatt', detail: 'auf 734,00 €', amount: -110.1, kind: 'discount' as const },
];

describe('OfferSplitDialog', () => {
  it('pre-selects all lines and requires un-ticking at least one', () => {
    render(<OfferSplitDialog lines={lines} onClose={vi.fn()} onConfirm={vi.fn()} />);

    expect(screen.getByTestId('offer-split-accepted-total')).toHaveTextContent('1.523,90 €');
    expect(screen.getByTestId('offer-split-moved-total')).toHaveTextContent('0,00 €');
    expect(screen.getByRole('button', { name: 'Annehmen & Teilangebot erstellen' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('Alle Zeilen sind angenommen');
  });

  it('splits the ticked accepted lines from the unticked suboffer lines', () => {
    const onConfirm = vi.fn();
    render(<OfferSplitDialog lines={lines} onClose={vi.fn()} onConfirm={onConfirm} />);

    // The customer accepted only the Oberliga line: un-tick the six youth/discount lines.
    [2, 3, 4, 5, 6, 7].forEach((row) =>
      fireEvent.click(screen.getByLabelText(`Zeile ${row} angenommen`))
    );

    expect(screen.getByTestId('offer-split-accepted-total')).toHaveTextContent('900,00 €');
    expect(screen.getByTestId('offer-split-moved-total')).toHaveTextContent('623,90 €');
    expect(screen.getByRole('button', { name: 'Annehmen & Teilangebot erstellen' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Annehmen & Teilangebot erstellen' }));
    expect(onConfirm).toHaveBeenCalledWith([0]);
  });

  it('treats a line ticked back on as accepted', () => {
    const onConfirm = vi.fn();
    render(<OfferSplitDialog lines={lines} onClose={vi.fn()} onConfirm={onConfirm} />);

    fireEvent.click(screen.getByLabelText('Zeile 2 angenommen'));
    fireEvent.click(screen.getByLabelText('Zeile 2 angenommen'));
    [2, 3, 4, 5, 6, 7].forEach((row) =>
      fireEvent.click(screen.getByLabelText(`Zeile ${row} angenommen`))
    );
    fireEvent.click(screen.getByRole('button', { name: 'Annehmen & Teilangebot erstellen' }));

    expect(onConfirm).toHaveBeenCalledWith([0]);
  });

  it('requires at least one accepted line', () => {
    render(<OfferSplitDialog lines={lines} onClose={vi.fn()} onConfirm={vi.fn()} />);

    lines.forEach((_, index) => fireEvent.click(screen.getByLabelText(`Zeile ${index + 1} angenommen`)));

    expect(screen.getByTestId('offer-split-accepted-total')).toHaveTextContent('0,00 €');
    expect(screen.getByRole('button', { name: 'Annehmen & Teilangebot erstellen' })).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('Mindestens eine Zeile muss angenommen werden.');
  });

  it('disables the actions while saving', () => {
    render(<OfferSplitDialog lines={lines} saving onClose={vi.fn()} onConfirm={vi.fn()} />);
    expect(screen.getByRole('button', { name: '…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Abbrechen' })).toBeDisabled();
  });
});
