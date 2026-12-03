import { useState } from 'react';
import { offerLinesTotal, type OfferLine, type OfferLineKind } from '../../../../shared/lib/offerLines';

const euro = (n: number) => new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(n);
const KINDS: Array<[OfferLineKind, string]> = [['league', 'Liga'], ['fee', 'Gebühr'], ['discount', 'Rabatt'], ['optional', 'Optional']];

interface Props {
  lines: OfferLine[];
  saving?: boolean;
  onClose: () => void;
  /** Indexes (into `lines`) of the lines that were accepted. */
  onConfirm: (acceptedLineIndexes: number[]) => void;
}

/**
 * Partial acceptance of a sent offer: tick the lines the customer accepted. The unticked
 * lines move into a suboffer that stays "sent" (nothing is re-sent) — see offers.split.
 */
export function OfferSplitDialog({ lines, saving, onClose, onConfirm }: Props) {
  const [accepted, setAccepted] = useState<boolean[]>(() => lines.map(() => true));

  const acceptedIndexes = accepted.flatMap((isAccepted, index) => (isAccepted ? [index] : []));
  const acceptedLines = lines.filter((_, index) => accepted[index]);
  const movedLines = lines.filter((_, index) => !accepted[index]);
  const allAccepted = acceptedIndexes.length === lines.length;
  const noneAccepted = acceptedIndexes.length === 0;
  const canConfirm = !saving && !allAccepted && !noneAccepted;

  const hint = noneAccepted
    ? 'Mindestens eine Zeile muss angenommen werden.'
    : allAccepted
      ? 'Alle Zeilen sind angenommen – nutze „Mark as Accepted“ für eine vollständige Annahme.'
      : 'Nicht angekreuzte Zeilen wandern in ein Teilangebot. Es bleibt „gesendet“ und wird nicht erneut verschickt.';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="offer-split-title"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        background: 'rgba(0,0,0,0.5)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1100,
        padding: '1rem',
        backdropFilter: 'blur(2px)',
      }}
    >
      <div className="card" style={{ width: '100%', maxWidth: '820px', maxHeight: '90vh', overflow: 'auto', padding: 'var(--spacing-xl)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--spacing-md)' }}>
          <h2 id="offer-split-title" style={{ margin: 0, fontSize: 'var(--font-size-xl)' }}>Teilweise annehmen</h2>
          <button className="btn btn-ghost btn-sm" onClick={onClose} disabled={saving} aria-label="Schließen">✕</button>
        </div>

        <p style={{ margin: '0 0 var(--spacing-lg) 0', fontSize: 'var(--font-size-md)', color: 'var(--text-muted)' }}>
          Kreuze die Zeilen an, die der Kunde angenommen hat. Die übrigen Zeilen wandern in ein Teilangebot.
        </p>

        <div className="table-container">
          <table className="table">
            <thead>
              <tr>
                <th aria-label="Angenommen" />
                <th>Bezeichnung</th>
                <th>Detail</th>
                <th>Art</th>
                <th style={{ textAlign: 'right' }}>Betrag</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((line, index) => (
                <tr key={index} data-testid="offer-split-row">
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Zeile ${index + 1} angenommen`}
                      checked={accepted[index] ?? false}
                      disabled={saving}
                      onChange={(event) => {
                        const isChecked = event.target.checked;
                        setAccepted((current) => current.map((value, i) => (i === index ? isChecked : value)));
                      }}
                    />
                  </td>
                  <td>{line.label}</td>
                  <td>{line.detail}</td>
                  <td>{KINDS.find(([kind]) => kind === line.kind)?.[1]}</td>
                  <td style={{ textAlign: 'right' }}>{euro(line.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 'var(--spacing-lg)',
            margin: 'var(--spacing-lg) 0',
            padding: 'var(--spacing-md)',
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border-color)',
            borderRadius: 'var(--border-radius-md)',
          }}
        >
          <div style={{ flex: 1 }}>
            <span className="summary-card-label">Angenommen ({acceptedIndexes.length})</span>
            <strong data-testid="offer-split-accepted-total" style={{ display: 'block', fontSize: 'var(--font-size-lg)', color: 'var(--success-color)' }}>
              {euro(offerLinesTotal(acceptedLines))}
            </strong>
          </div>
          <div style={{ flex: 1 }}>
            <span className="summary-card-label">Teilangebot ({movedLines.length})</span>
            <strong data-testid="offer-split-moved-total" style={{ display: 'block', fontSize: 'var(--font-size-lg)', color: 'var(--text-muted)' }}>
              {euro(offerLinesTotal(movedLines))}
            </strong>
          </div>
        </div>

        <p
          role={noneAccepted || allAccepted ? 'alert' : undefined}
          style={{ margin: '0 0 var(--spacing-lg) 0', fontSize: 'var(--font-size-sm)', color: noneAccepted || allAccepted ? 'var(--danger-color)' : 'var(--text-muted)' }}
        >
          {hint}
        </p>

        <div style={{ display: 'flex', gap: 'var(--spacing-md)', justifyContent: 'flex-end' }}>
          <button className="btn btn-ghost" onClick={onClose} disabled={saving}>Abbrechen</button>
          <button
            className="btn btn-primary"
            style={{ background: 'var(--success-color)' }}
            onClick={() => onConfirm(acceptedIndexes)}
            disabled={!canConfirm}
          >
            {saving ? '…' : 'Annehmen & Teilangebot erstellen'}
          </button>
        </div>
      </div>
    </div>
  );
}
